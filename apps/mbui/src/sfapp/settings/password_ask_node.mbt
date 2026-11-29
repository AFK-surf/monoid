// An agent's request for an external password (`$.password` / `passwordAsk`) rendered as a card in chat.
// Separate from the built-in vault (`vault_ask_node.mbt`), matching its exact `@sf.ask_what` / `@sf.ask_title` /
// `@sf.ask_note` / `ask_typed` visual language.
//
// Universal external password flow:
// - Title: `使用 <bold query/uri>` (matching `vault_title_runs`), reason directly below, wrapped mono command,
//   matched item or on-demand 1Password picker, concise delivery mode & allowed hosts (warning ink for plaintext).
// - Base path: "这次手动填入" is always available (token / login / ssh_key masked input with placeholder & paste,
//   matching `vault_foot_node`'s `ask_typed` layout; cleared once sent).
// - Desktop 1Password (`@hostapi.passwords()`): offers "用 1Password 查找"; only on press runs `op item list`,
//   matches via `op_match_items`, shows candidate (or picker when >1), then `允许（来自 1Password）` runs `op item get`
//   and forwards through `password.approve(provider="1password")`. Never runs `op` before press.
// - Android Autofill (`@hostapi.autofill()`): offers "从密码管理器填入" when request has a host; calls `autofill_ask(host)`,
//   takes login via `autofill_take`, calls `autofill_end`, fills typed fields, approves with `provider="typed"`.
// - Concentric card foot buttons via `@sf.ask_buttons_node` (zero corner faults).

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
  @hostapi.autofill_forget()
}

///|
// kept across runs: immutable styles
let pw_card_foot_col : @ui.Style = @ui.css("w=Full gap=S2")

///|
// kept across runs: immutable styles
let pw_detail_row : @ui.Style = @ui.css("w=Full gap=S1")

///|
// kept across runs: immutable styles (matches `ask_command`, wrapped so full command is always readable)
let pw_command_style : @ui.TextStyle = @ui.text_style(size=Caption, leading=L4_75, color=Muted, wrap=true, w=Full)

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
fn pw_title_runs(a : PasswordAsked) -> Array[@ui.Run] {
  let t = @sf.theme()
  let named = fn(n : String) { @ui.span(n, weight=600, color=t.p.text) }
  let words = fn(w : String) { @ui.span(w, weight=400, color=t.p.text) }
  let target = if a.query != "" { a.query } else { a.uri }
  if target != "" {
    fill_named("android-settings.vault.ask.use", [("name", target)], named, words)
  } else {
    [words(tr("web-pages.passwords.card.title"))]
  }
}

///|
fn pw_delivery_runs(a : PasswordAsked) -> Array[@ui.Run] {
  let t = @sf.theme()
  let runs : Array[@ui.Run] = []
  let risky = a.mode == "env" || a.mode == "file"
  if a.mode != "" {
    runs.push(@ui.span(pw_mode_label(a.mode), color=if risky { t.p.warn_ink } else { t.p.muted }))
  }
  if !a.hosts.is_empty() {
    if !runs.is_empty() {
      runs.push(@ui.span("，", color=t.p.muted))
    }
    runs.push(@ui.span(fill("web-pages.passwords.card.hosts", [("hosts", a.hosts.join(", "))]), color=t.p.muted))
  }
  runs
}

///|
/// Render the body details of an external password request, matching `vault_asked_node`'s hierarchy:
/// title (`使用 <bold name>`) -> reason -> matched item / 1Password picker -> wrapped mono command -> delivery & hosts.
pub fn password_ask_details_node(
  v : @view.View,
  ask : () -> PasswordAsked,
  op_matched? : ((@view.View) -> Unit)? = None,
  has_op_matched? : () -> Bool = fn() { false },
) -> Unit {
  v.box(fn(b) {
    @sf.style_node(b, fn() { @sf.ask_what })
    // 1. Title: 使用 <bold query/uri>
    vault_runs_node(b, fn() { pw_title_runs(ask()) }, @sf.ask_title) |> ignore
    // 2. Reason directly, no label
    b.show(fn() { ask().reason != "" }, fn(s) {
      @sf.words_node(s, fn() { ask().reason }, fn() { @sf.ask_note }) |> ignore
    })
    // 3. Matched item / on-demand 1Password candidates
    match op_matched {
      Some(render_op) =>
        b.show(has_op_matched, fn(s) {
          @sf.style_node(s, fn() { pw_detail_row })
          render_op(s)
        })
      None => ()
    }
    b.show(fn() { !has_op_matched() && ask().matched_item_name != "" }, fn(s) {
      vault_runs_node(
        s,
        fn() {
          let a = ask()
          let t = @sf.theme()
          let src = pw_provider_label(a.provider)
          [
            @ui.span(tr("web-pages.passwords.card.labelMatched"), color=t.p.muted),
            @ui.span(a.matched_item_name, weight=500, color=t.p.text),
            @ui.span("（" + src + "）", color=t.p.muted),
          ]
        },
        @sf.ask_note,
      )
      |> ignore
    })
    // 4. Command in quiet mono (wrapped, never ellipsised)
    b.show(fn() { ask().command != "" }, fn(s) {
      vault_runs_node(s, fn() { [@ui.span(ask().command, mono=true)] }, pw_command_style) |> ignore
    })
    // 5. Delivery mode & allowed hosts (warning ink for plaintext env/file)
    b.show(fn() { ask().mode != "" || !ask().hosts.is_empty() }, fn(s) {
      vault_runs_node(s, fn() { pw_delivery_runs(ask()) }, @sf.ask_note) |> ignore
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
  let typed_ver = @signals.signal(0)
  let bump_typed = fn(_ : String) { typed_ver.set(typed_ver.untracked() + 1) }

  let same_s = fn(a : String, b : String) { a == b }
  // On-demand 1Password `op item list` -> candidate selection -> `op item get` state
  let op_step = @signals.signal("", same=same_s) // "", "listing", "candidates", "empty", "notSignedIn", "notInstalled"
  let op_candidates_ref : Ref[Array[OpMatchedItem]] = Ref([])
  let op_candidates_ver : @signals.Signal[Int] = @signals.signal(0)
  let op_picked_id = @signals.signal("", same=same_s)
  let op_list_ref : Ref[@hostapi.OpRun?] = Ref(None)
  let op_list_ver : @signals.Signal[Int] = @signals.signal(0)
  let op_get_ref : Ref[@hostapi.OpRun?] = Ref(None)
  let op_get_ver : @signals.Signal[Int] = @signals.signal(0)
  let op_get_title_ref : Ref[String] = Ref("")

  // Android system autofill state (`@hostapi.autofill()`)
  let af_asking = @signals.signal(false)
  let af_host_ref : Ref[String] = Ref("")

  let selected_op_item = fn() -> OpMatchedItem? {
    let _ = op_candidates_ver.get()
    let pid = op_picked_id.get()
    for it in op_candidates_ref.val {
      if it.id == pid {
        return Some(it)
      }
    }
    op_candidates_ref.val.get(0)
  }

  let clear_typed = fn() {
    typed_value_field.set("")
    typed_user_field.set("")
    typed_pass_field.set("")
    typed_ssh_field.set("")
    typed_ver.set(typed_ver.untracked() + 1)
  }

  let typed_empty = fn() {
    let _ = typed_ver.get()
    let a = ask()
    if a.kind == "ssh_key" || a.mode == "ssh" {
      typed_ssh_field.text().trim(chars=" \t\n\r").is_empty()
    } else if a.kind == "login" {
      typed_pass_field.text().trim(chars=" \t\n\r").is_empty()
    } else {
      typed_value_field.text().trim(chars=" \t\n\r").is_empty()
    }
  }

  let stop_autofill = fn() {
    if af_asking.untracked() {
      af_asking.set(false)
      af_host_ref.val = ""
      @hostapi.autofill_end()
    }
  }

  let start_op_lookup = fn() {
    let a = @signals.untracked(ask)
    if a.request == "" || op_step.untracked() == "listing" {
      return
    }
    match op_list_ref.val {
      Some(prev) => {
        prev.end()
        op_list_ref.val = None
      }
      None => ()
    }
    match op_start_list() {
      Some(run) => {
        op_step.set("listing")
        op_list_ref.val = Some(run)
        op_list_ver.set(op_list_ver.untracked() + 1)
      }
      None => op_step.set("notInstalled")
    }
  }

  let start_android_autofill = fn() {
    let a = @signals.untracked(ask)
    let host = op_target_host(a.uri, a.hosts)
    if host == "" {
      return
    }
    if @hostapi.autofill_ask(host) {
      af_host_ref.val = host
      af_asking.set(true)
    }
  }

  let approve_typed = fn() {
    let a = @signals.untracked(ask)
    if a.request == "" || pw_pending.contains(a.request) || @signals.untracked(typed_empty) {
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
  }

  let deny_call = fn() {
    stop_autofill()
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

  let can_op = fn() { @hostapi.passwords() }
  let can_autofill = fn() {
    !@hostapi.passwords() && @hostapi.autofill() && op_target_host(ask().uri, ask().hosts) != ""
  }

  @sf.ask_card_node(v, fn(c) {
    // 1. Watch on-demand `op item list` completion
    c.reacts(
      fn() {
        let _ = op_list_ver.get()
        match op_list_ref.val {
          Some(r) => r.done()
          None => None
        }
      },
      fn(done_opt) {
        guard done_opt is Some(d) else { return }
        match op_list_ref.val {
          Some(r) => {
            r.end()
            op_list_ref.val = None
            op_list_ver.set(op_list_ver.untracked() + 1)
          }
          None => ()
        }
        if d.code != 0 {
          if d.code == -1 || d.err.contains("not found") {
            op_step.set("notInstalled")
          } else {
            op_step.set("notSignedIn")
          }
          return
        }
        let a = @signals.untracked(ask)
        let matches = op_match_items(d.out, a.query, a.uri, a.hosts)
        op_candidates_ref.val = matches
        op_candidates_ver.set(op_candidates_ver.untracked() + 1)
        if matches.is_empty() {
          op_picked_id.set("")
          op_step.set("empty")
        } else {
          op_picked_id.set(matches[0].id)
          op_step.set("candidates")
        }
      },
    )

    // 2. Watch `op item get` completion and forward extracted secret to `password.approve`
    c.reacts(
      fn() {
        let _ = op_get_ver.get()
        match op_get_ref.val {
          Some(r) => r.done()
          None => None
        }
      },
      fn(done_opt) {
        guard done_opt is Some(d) else { return }
        match op_get_ref.val {
          Some(r) => {
            r.end()
            op_get_ref.val = None
            op_get_ver.set(op_get_ver.untracked() + 1)
          }
          None => ()
        }
        let a = @signals.untracked(ask)
        if d.code != 0 {
          pw_pending.remove(a.request)
          if d.code == -1 || d.err.contains("not found") {
            op_step.set("notInstalled")
          } else {
            op_step.set("notSignedIn")
          }
          return
        }
        let (val, user, pass, pk) = op_extract_secret(d.out, a.kind)
        let chosen_name = if op_get_title_ref.val != "" {
          op_get_title_ref.val
        } else if a.matched_item_name != "" {
          a.matched_item_name
        } else {
          a.query
        }
        let params : Array[(String, Json)] = [
          ("workspace", str(@signals.untracked(ws))),
          ("request", str(a.request)),
          ("provider", str("1password")),
          ("matchedName", str(chosen_name)),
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

    // 3. Watch Android system autofill (`@hostapi.autofill_take`) and populate typed fields
    c.reacts(
      fn() {
        if af_asking.get() {
          match @hostapi.autofill_take() {
            Some((host, username, password)) if host == af_host_ref.val => Some((username, password))
            _ => None
          }
        } else {
          None
        }
      },
      fn(got) {
        guard got is Some((username, password)) else { return }
        @signals.untracked(fn() {
          stop_autofill()
          let a = ask()
          if a.kind == "login" {
            typed_user_field.set(username)
            typed_pass_field.set(password)
          } else {
            typed_value_field.set(password)
          }
          typed_ver.set(typed_ver.untracked() + 1)
          if a.request != "" {
            pw_typed_open[a.request] = true
          }
        })
      },
    )

    password_ask_details_node(
      c,
      ask,
      has_op_matched=fn() { op_step.get() == "candidates" },
      op_matched=Some(fn(s) {
        s.pick(
          fn() {
            let _ = op_candidates_ver.get()
            op_candidates_ref.val.length() > 1
          },
          fn(ps, multiple) {
            if multiple {
              @sf.select_node(
                ps,
                fn() { op_picked_id.get() },
                fn() {
                  let _ = op_candidates_ver.get()
                  op_candidates_ref.val.map(fn(it) {
                    let lbl = if it.vault != "" { it.title + "（" + it.vault + "）" } else { it.title }
                    (it.id, lbl)
                  })
                },
                fn(id) { op_picked_id.set(id) },
                label=fn() { tr("web-pages.passwords.card.opPick") },
                whole=true,
              )
            } else {
              vault_runs_node(
                ps,
                fn() {
                  let t = @sf.theme()
                  match selected_op_item() {
                    Some(it) => {
                      let suffix = if it.vault != "" { "（1Password / " + it.vault + "）" } else { "（1Password）" }
                      [
                        @ui.span(tr("web-pages.passwords.card.labelMatched"), color=t.p.muted),
                        @ui.span(it.title, weight=500, color=t.p.text),
                        @ui.span(suffix, color=t.p.muted),
                      ]
                    }
                    None => []
                  }
                },
                @sf.ask_note,
              )
              |> ignore
            }
          },
        )
      }),
    )

    c.pick(
      fn() {
        if !mine() {
          "theirs"
        } else {
          let a = ask()
          if a.answer == "typed" || pw_typed_open.get(a.request).unwrap_or(false) {
            "typed"
          } else if op_step.get() == "candidates" {
            "op_candidates"
          } else if a.answer == "" {
            "approve"
          } else {
            a.answer
          }
        }
      },
      fn(p, mode) {
        let busy = fn() { pw_pending.contains(ask().request) || op_step.get() == "listing" }
        match mode {
          "typed" => {
            @sf.style_node(p, fn() { pw_card_foot_col })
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
                @sf.style_node(fp, fn() { ask_typed })
                match fkind {
                  "login" => {
                    @sf.input_node(
                      fp,
                      typed_user_field,
                      placeholder=tr("web-pages.passwords.card.typedUsername"),
                      solid=true,
                      card_words=true,
                      edited=bump_typed,
                    )
                    |> ignore
                    @sf.input_node(
                      fp,
                      typed_pass_field,
                      placeholder=tr("web-pages.passwords.card.typedPassword"),
                      solid=true,
                      secret=true,
                      card_words=true,
                      edited=bump_typed,
                      submitted=fn(_) { approve_typed() },
                    )
                    |> ignore
                  }
                  "ssh" =>
                    @sf.textarea_node(
                      fp,
                      typed_ssh_field,
                      rows=4,
                      placeholder=tr("web-pages.passwords.card.typedSshKey"),
                      solid=true,
                      card_words=true,
                      edited=bump_typed,
                    )
                    |> ignore
                  _ =>
                    @sf.input_node(
                      fp,
                      typed_value_field,
                      placeholder=tr("web-pages.passwords.card.typedValue"),
                      solid=true,
                      secret=true,
                      card_words=true,
                      edited=bump_typed,
                      submitted=fn(_) { approve_typed() },
                    )
                    |> ignore
                }
              },
            )
            @sf.words_node(p, fn() { tr("web-pages.passwords.card.typedNote") }, fn() { @sf.ask_note }) |> ignore
            @sf.ask_buttons_node(p, fn(row) {
              @sf.button_node(
                row,
                fn() { tr("web-pages.passwords.card.approveTyped") },
                approve_typed,
                tone=Primary,
                disabled=fn() { busy() || typed_empty() },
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
          "op_candidates" =>
            @sf.ask_buttons_node(p, fn(row) {
              @sf.button_node(
                row,
                fn() { fill("web-pages.passwords.card.approveFrom", [("provider", tr("web-pages.passwords.provider1Password"))]) },
                fn() {
                  let a = @signals.untracked(ask)
                  guard @signals.untracked(selected_op_item) is Some(it) else { return }
                  if a.request == "" || pw_pending.contains(a.request) {
                    return
                  }
                  pw_pending[a.request] = true
                  op_get_title_ref.val = it.title
                  match op_start_get(it.id, it.vault) {
                    Some(run) => {
                      op_get_ref.val = Some(run)
                      op_get_ver.set(op_get_ver.untracked() + 1)
                    }
                    None => {
                      pw_pending.remove(a.request)
                      op_step.set("notInstalled")
                    }
                  }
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
                    op_get_title_ref.val = a.matched_item_name
                    match op_start_get(a.matched_id, "") {
                      Some(run) => {
                        op_get_ref.val = Some(run)
                        op_get_ver.set(op_get_ver.untracked() + 1)
                      }
                      None => {
                        pw_pending.remove(a.request)
                        op_step.set("notInstalled")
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
            let status_note = fn() {
              if af_asking.get() {
                tr("web-pages.passwords.card.autofillWaiting")
              } else {
                match op_step.get() {
                  "listing" => tr("web-pages.passwords.card.finding1Password")
                  "empty" => tr("web-pages.passwords.card.opNoMatch")
                  "notSignedIn" => tr("web-pages.passwords.opNotSignedInGuide")
                  "notInstalled" => tr("web-pages.passwords.opNotInstalledGuide")
                  _ => if !can_op() && !can_autofill() { tr("web-pages.passwords.card.disconnectedGuide") } else { "" }
                }
              }
            }
            p.show(fn() { status_note() != "" }, fn(s) {
              @sf.words_node(s, status_note, fn() { @sf.ask_note }) |> ignore
            })
            @sf.ask_buttons_node(p, fn(row) {
              row.show(can_op, fn(s) {
                @sf.button_node(
                  s,
                  fn() { tr("web-pages.passwords.card.find1Password") },
                  start_op_lookup,
                  tone=Primary,
                  disabled=busy,
                  card_words=true,
                )
                |> ignore
              })
              row.show(can_autofill, fn(s) {
                @sf.button_node(
                  s,
                  fn() { tr("web-pages.passwords.card.autofillAndroid") },
                  start_android_autofill,
                  tone=Primary,
                  disabled=busy,
                  card_words=true,
                )
                |> ignore
              })
              @sf.button_node(
                row,
                fn() { tr("web-pages.passwords.card.fillOnce") },
                open_typed,
                tone=if !@signals.untracked(can_op) && !@signals.untracked(can_autofill) { Primary } else { Ghost },
                card_words=true,
              )
              |> ignore
              row.show(fn() { !can_op() && !can_autofill() }, fn(s) {
                @sf.button_node(
                  s,
                  fn() { tr("web-pages.passwords.card.goConnect") },
                  fn() { (core.push)(Route::Passwords) },
                  tone=Ghost,
                  card_words=true,
                )
                |> ignore
              })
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
            @sf.words_node(
              p,
              fn() {
                match op_step.get() {
                  "listing" => tr("web-pages.passwords.card.finding1Password")
                  "empty" => tr("web-pages.passwords.card.opNoMatch")
                  "notSignedIn" => tr("web-pages.passwords.opNotSignedInGuide")
                  "notInstalled" => tr("web-pages.passwords.opNotInstalledGuide")
                  _ => tr("web-pages.passwords.card.lockedGuide")
                }
              },
              fn() { @sf.ask_note },
            )
            |> ignore
            @sf.ask_buttons_node(p, fn(row) {
              @sf.button_node(
                row,
                fn() { tr("web-pages.passwords.card.unlock") },
                fn() { (core.push)(Route::Passwords) },
                tone=Primary,
                card_words=true,
              )
              |> ignore
              row.show(can_op, fn(s) {
                @sf.button_node(
                  s,
                  fn() { tr("web-pages.passwords.card.find1Password") },
                  start_op_lookup,
                  tone=Ghost,
                  disabled=busy,
                  card_words=true,
                )
                |> ignore
              })
              row.show(can_autofill, fn(s) {
                @sf.button_node(
                  s,
                  fn() { tr("web-pages.passwords.card.autofillAndroid") },
                  start_android_autofill,
                  tone=Ghost,
                  disabled=busy,
                  card_words=true,
                )
                |> ignore
              })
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
            @sf.words_node(
              p,
              fn() {
                match op_step.get() {
                  "listing" => tr("web-pages.passwords.card.finding1Password")
                  "empty" => tr("web-pages.passwords.card.opNoMatch")
                  "notSignedIn" => tr("web-pages.passwords.opNotSignedInGuide")
                  "notInstalled" => tr("web-pages.passwords.opNotInstalledGuide")
                  _ => tr("web-pages.passwords.card.notFoundGuide")
                }
              },
              fn() { @sf.ask_note },
            )
            |> ignore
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
              row.show(can_op, fn(s) {
                @sf.button_node(
                  s,
                  fn() { tr("web-pages.passwords.card.find1Password") },
                  start_op_lookup,
                  tone=Ghost,
                  disabled=busy,
                  card_words=true,
                )
                |> ignore
              })
              row.show(can_autofill, fn(s) {
                @sf.button_node(
                  s,
                  fn() { tr("web-pages.passwords.card.autofillAndroid") },
                  start_android_autofill,
                  tone=Ghost,
                  disabled=busy,
                  card_words=true,
                )
                |> ignore
              })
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
            @sf.words_node(p, fn() { tr("web-pages.passwords.card.elsewhere") }, fn() { @sf.ask_note }) |> ignore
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
    fn() { @sf.ask_note },
  )
  |> ignore
}
