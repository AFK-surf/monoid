// Settings › Password manager (Bitwarden): connect, unlock, configure unlock method & timeout, view use history,
// and disconnect with confirmation. Gated by experimental `betaOnly` feature `passwordManagers`. Separate from the built-in vault.

///|
// kept across runs: immutable style
let pw_page_col : @ui.Style = @ui.css("w=Full gap=S3")

///|
// kept across runs: immutable style
let pw_head_col : @ui.Style = @ui.css("w=Full gap=S0_5")

///|
// kept across runs: immutable style
let pw_hist_item : @ui.Style = @ui.css("w=Full gap=S0_5")

///|
// kept across runs: immutable style
let pw_page_note : @ui.TextStyle = @ui.text_style(size=Caption, leading=L4_75, color=Muted, w=Full)

///|
// kept across runs: immutable style
let pw_page_status : @ui.TextStyle = @ui.text_style(size=Caption, leading=L4_75, weight=Medium, color=Fg, w=Full)

///|
// kept across runs: immutable style
let pw_page_title : @ui.TextStyle = @ui.text_style(size=Ui, leading=L5, weight=Medium, color=Fg, w=Full)

///|
fn pw_unlock_method_label(m : String) -> String {
  match m {
    "pin" => @sf.t("web-pages.passwords.unlockPin")
    "password" => @sf.t("web-pages.passwords.unlockPassword")
    _ => @sf.t("web-pages.passwords.unlockBiometric")
  }
}

///|
fn pw_history_provider_label(p : String) -> String {
  match p {
    "bitwarden" => @sf.t("web-pages.passwords.providerBitwarden")
    "1password" => @sf.t("web-pages.passwords.provider1Password")
    "typed" => @sf.t("web-pages.passwords.providerTyped")
    _ => ""
  }
}

///|
fn pw_format_hm(secs : Double) -> String {
  if secs <= 0.0 {
    return ""
  }
  let ms = secs * 1000.0
  let day_ms = 86400000.0
  let local_ms = ms + @ui.utc_offset_min(ms).to_double() * 60000.0
  let days = (local_ms / day_ms).floor()
  let minutes = ((local_ms - days * day_ms) / 60000.0).floor().to_int()
  let two = fn(n : Int) { if n < 10 { "0" + n.to_string() } else { n.to_string() } }
  "\{two(minutes / 60)}:\{two(minutes % 60)}"
}

///|
fn pw_onepassword_card_node(p : @view.View, status : () -> String) -> Unit {
  p.show(fn() { status() != "" }, fn(s) {
    @sf.ask_card_node(s, fn(c) {
      c.box(fn(col) {
        @sf.style_node(col, fn() { pw_head_col })
        @sf.words_node(col, fn() { @sf.t("web-pages.passwords.opTitle") }, fn() { pw_page_title }) |> ignore
        @sf.words_node(
          col,
          fn() {
            match status() {
              "ready" => @sf.t("web-pages.passwords.opReady")
              "notSignedIn" => @sf.t("web-pages.passwords.opNotSignedIn")
              _ => @sf.t("web-pages.passwords.opNotInstalled")
            }
          },
          fn() { pw_page_status },
        )
        |> ignore
        col.show(fn() { status() != "ready" }, fn(g) {
          @sf.words_node(
            g,
            fn() {
              if status() == "notSignedIn" {
                @sf.t("web-pages.passwords.opNotSignedInGuide")
              } else {
                @sf.t("web-pages.passwords.opNotInstalledGuide")
              }
            },
            fn() { pw_page_note },
          )
          |> ignore
        })
      })
      |> ignore
    })
    |> ignore
  })
}

///|
pub fn passwords_node(
  v : @view.View,
  core : Core,
  here : () -> @settings.Here,
  on_back~ : () -> Unit,
  frame~ : () -> PageFrame,
  said? : (@sf.PageSaid) -> Unit,
  width? : () -> Double,
) -> Unit {
  let ws = fn() { here().workspace }
  let state = fn() { (core.topic)("passwords", { "workspace": Json::string(ws()) }).get().value }

  let server_field = @ui.Field::new(text="https://vault.bitwarden.com")
  let email_field = @ui.Field::new()
  let password_field = @ui.Field::new()
  let client_id_field = @ui.Field::new()
  let client_secret_field = @ui.Field::new()
  let otp_field = @ui.Field::new()
  let pin_field = @ui.Field::new()
  let unlock_pw_field = @ui.Field::new()
  let unlock_pin_field = @ui.Field::new()
  let change_pin_field = @ui.Field::new()

  let same_s = fn(a : String, b : String) { a == b }
  let show_form = @signals.signal(false)
  let auth_mode = @signals.signal("password", same=same_s)
  let unlock_method = @signals.signal("biometric", same=same_s)
  let pending_pin_change = @signals.signal(false)
  let challenge_kind = @signals.signal("", same=same_s)
  let challenge_msg = @signals.signal("", same=same_s)
  let busy = @signals.signal(false)
  let confirm_opened = @signals.signal(false)
  let op_status = @signals.signal("", same=same_s)
  let op_probe : Ref[@hostapi.OpRun?] = Ref(None)
  let op_probe_ver : @signals.Signal[Int] = @signals.signal(0)
  if @hostapi.passwords() {
    match @settings.op_start_whoami() {
      Some(r) => {
        op_probe.val = Some(r)
        op_probe_ver.set(1)
      }
      None => op_status.set("notInstalled")
    }
  }
  let effective_op_status = fn() {
    let from_state = text(state(), "onePasswordStatus")
    if from_state != "" {
      from_state
    } else {
      op_status.get()
    }
  }

  let open_disconnect_confirm = fn() {
    let s = @signals.untracked(state)
    let acct = text(s, "email")
    let srv = text(s, "serverUrl")
    let facts : Array[(String, String)] = []
    if acct != "" {
      facts.push((@sf.t("web-pages.passwords.factAccount"), acct))
    }
    if srv != "" {
      facts.push((@sf.t("web-pages.passwords.factServer"), srv))
    }
    @settings.confirm(
      @sf.t("web-pages.passwords.disconnectConfirmTitle"),
      @sf.t("web-pages.passwords.disconnectConfirmBody"),
      @sf.t("web-pages.passwords.disconnect"),
      danger=true,
      facts~,
      fn() {
        (core.call)(
          "password.disconnect",
          Json::object({ "workspace": Json::string(@signals.untracked(ws)) }),
          fn(res) {
            match res {
              Ok(_) => ()
              Err(e) => (core.say)(@settings.error_text(e))
            }
          },
        )
      },
    )
  }

  @sf.page_node(
    v,
    fn() { @sf.t("web-pages.passwords.title") },
    on_back~,
    frame~,
    said?,
    width?,
    lead=fn() { @sf.t("web-pages.passwords.lead") },
    fn() { ["main"] },
    fn(b, _key) {
      b.reacts(
        fn() {
          let _ = op_probe_ver.get()
          match op_probe.val {
            Some(r) => r.done()
            None => None
          }
        },
        fn(done_opt) {
          guard done_opt is Some(d) else { return }
          match op_probe.val {
            Some(r) => {
              r.end()
              op_probe.val = None
              op_probe_ver.set(op_probe_ver.untracked() + 1)
            }
            None => ()
          }
          if d.code == 0 {
            op_status.set("ready")
          } else if d.code == -1 || d.err.contains("not found") {
            op_status.set("notInstalled")
          } else {
            op_status.set("notSignedIn")
          }
        },
      )
      b.reacts(fn() { flag(state(), "showDisconnectConfirm") }, fn(show) {
        if show && !confirm_opened.untracked() {
          confirm_opened.set(true)
          open_disconnect_confirm()
        }
      })
      b.pick(
        fn() {
          let s = state()
          if s is None {
            "loading"
          } else if !flag(s, "available") {
            "unavailable"
          } else if flag(s, "connected") {
            "connected"
          } else {
            "disconnected"
          }
        },
        fn(p, view_kind) {
          match view_kind {
            "unavailable" =>
              @sf.ask_card_node(p, fn(c) {
                @sf.words_node(c, fn() { @sf.t("web-pages.passwords.unavailable") }, fn() { pw_page_note }) |> ignore
              })
              |> ignore
            "disconnected" => {
              @sf.style_node(p, fn() { pw_page_col })
              @sf.ask_card_node(p, fn(c) {
                c.box(fn(col) {
                  @sf.style_node(col, fn() { pw_page_col })
                  col.box(fn(head) {
                    @sf.style_node(head, fn() { pw_head_col })
                    @sf.words_node(head, fn() { "Bitwarden" }, fn() { pw_page_title }) |> ignore
                    @sf.words_node(head, fn() { @sf.t("web-pages.passwords.statusDisconnected") }, fn() { pw_page_note })
                    |> ignore
                  })
                  |> ignore
                  // Explicit recommendation to use a dedicated Bitwarden account
                  @sf.words_node(col, fn() { @sf.t("web-pages.passwords.recommendSeparate") }, fn() { pw_page_note })
                  |> ignore
                  col.show(fn() { !show_form.get() && !flag(state(), "showConnectForm") }, fn(s) {
                    @sf.ask_buttons_node(s, fn(row) {
                      @sf.button_node(
                        row,
                        fn() { @sf.t("web-pages.passwords.connect") },
                        fn() { show_form.set(true) },
                        tone=Primary,
                        card_words=true,
                      )
                      |> ignore
                    })
                    |> ignore
                  })
                  col.show(fn() { show_form.get() || flag(state(), "showConnectForm") }, fn(fcol) {
                    @sf.style_node(fcol, fn() { pw_page_col })
                    @sf.field_node(fcol, fn() { @sf.t("web-pages.passwords.serverUrl") }, fn(f) {
                      @sf.input_node(f, server_field, label=@sf.t("web-pages.passwords.serverUrl"), solid=true) |> ignore
                    })
                    @sf.field_node(fcol, fn() { @sf.t("web-pages.passwords.authMode") }, fn(f) {
                      @sf.select_node(
                        f,
                        fn() { auth_mode.get() },
                        fn() {
                          [
                            ("password", @sf.t("web-pages.passwords.authPassword")),
                            ("apiKey", @sf.t("web-pages.passwords.authApiKey")),
                          ]
                        },
                        fn(x) { auth_mode.set(x) },
                        label=fn() { @sf.t("web-pages.passwords.authMode") },
                      )
                    })
                    @sf.field_node(fcol, fn() { @sf.t("web-pages.passwords.email") }, fn(f) {
                      @sf.input_node(f, email_field, label=@sf.t("web-pages.passwords.email"), solid=true) |> ignore
                    })
                    fcol.show(fn() { auth_mode.get() == "apiKey" }, fn(s) {
                      @sf.field_node(s, fn() { @sf.t("web-pages.passwords.clientId") }, fn(f) {
                        @sf.input_node(f, client_id_field, label=@sf.t("web-pages.passwords.clientId"), solid=true)
                        |> ignore
                      })
                      @sf.field_node(s, fn() { @sf.t("web-pages.passwords.clientSecret") }, fn(f) {
                        @sf.input_node(
                          f,
                          client_secret_field,
                          label=@sf.t("web-pages.passwords.clientSecret"),
                          solid=true,
                          secret=true,
                        )
                        |> ignore
                      })
                    })
                    @sf.field_node(fcol, fn() { @sf.t("web-pages.passwords.masterPassword") }, fn(f) {
                      @sf.input_node(
                        f,
                        password_field,
                        label=@sf.t("web-pages.passwords.masterPassword"),
                        solid=true,
                        secret=true,
                      )
                      |> ignore
                    })
                    fcol.show(fn() { challenge_kind.get() != "" || text(state(), "challengeKind") != "" }, fn(s) {
                      @sf.words_node(
                        s,
                        fn() {
                          let local_msg = challenge_msg.get()
                          if local_msg != "" { local_msg } else { text(state(), "challengeMessage") }
                        },
                        fn() { pw_page_note },
                      )
                      |> ignore
                      @sf.field_node(s, fn() { @sf.t("web-pages.passwords.twoFactorCode") }, fn(f) {
                        @sf.input_node(f, otp_field, label=@sf.t("web-pages.passwords.twoFactorCode"), solid=true)
                        |> ignore
                      })
                    })
                    @sf.field_node(fcol, fn() { @sf.t("web-pages.passwords.unlockMethod") }, fn(f) {
                      @sf.select_node(
                        f,
                        fn() { unlock_method.get() },
                        fn() {
                          [
                            ("biometric", @sf.t("web-pages.passwords.unlockBiometric")),
                            ("pin", @sf.t("web-pages.passwords.unlockPin")),
                            ("password", @sf.t("web-pages.passwords.unlockPassword")),
                          ]
                        },
                        fn(x) { unlock_method.set(x) },
                        label=fn() { @sf.t("web-pages.passwords.unlockMethod") },
                      )
                    })
                    fcol.show(fn() { unlock_method.get() == "pin" }, fn(s) {
                      @sf.field_node(s, fn() { @sf.t("web-pages.passwords.pin") }, fn(f) {
                        @sf.input_node(f, pin_field, label=@sf.t("web-pages.passwords.pin"), solid=true, secret=true)
                        |> ignore
                      })
                    })
                    @sf.ask_buttons_node(fcol, fn(row) {
                      @sf.button_node(
                        row,
                        fn() { @sf.t("web-pages.passwords.connect") },
                        fn() {
                          if busy.untracked() {
                            return
                          }
                          busy.set(true)
                          let params : Array[(String, Json)] = [
                            ("workspace", Json::string(@signals.untracked(ws))),
                            ("serverUrl", Json::string(server_field.text())),
                            ("authMode", Json::string(auth_mode.untracked())),
                            ("email", Json::string(email_field.text())),
                            ("masterPassword", Json::string(password_field.text())),
                            ("unlockMethod", Json::string(unlock_method.untracked())),
                          ]
                          if auth_mode.untracked() == "apiKey" {
                            params.push(("clientId", Json::string(client_id_field.text())))
                            params.push(("clientSecret", Json::string(client_secret_field.text())))
                          }
                          if unlock_method.untracked() == "pin" {
                            params.push(("pin", Json::string(pin_field.text())))
                          }
                          let code = otp_field.text().trim(chars=" \t\n\r").to_owned()
                          if code != "" {
                            let ck = {
                              let k = challenge_kind.untracked()
                              if k != "" { k } else { text(@signals.untracked(state), "challengeKind") }
                            }
                            if ck == "newDevice" {
                              params.push(("newDeviceOtp", Json::string(code)))
                            } else {
                              params.push(("twoFactorToken", Json::string(code)))
                            }
                          }
                          (core.call)("password.connect", Json::object(Map::from_array(params)), fn(res) {
                            busy.set(false)
                            match res {
                              Ok(v) => {
                                let st = text(Some(v), "status")
                                if st == "twoFactor" || st == "newDevice" {
                                  challenge_kind.set(st)
                                  challenge_msg.set(text(Some(v), "message"))
                                } else {
                                  password_field.set("")
                                  otp_field.set("")
                                  pin_field.set("")
                                  challenge_kind.set("")
                                  challenge_msg.set("")
                                  show_form.set(false)
                                }
                              }
                              Err(e) => (core.say)(@settings.error_text(e))
                            }
                          })
                        },
                        tone=Primary,
                        disabled=fn() { busy.get() },
                        card_words=true,
                      )
                      |> ignore
                    })
                    |> ignore
                  })
                })
                |> ignore
              })
              |> ignore
              pw_onepassword_card_node(p, effective_op_status)
            }
            "connected" => {
              @sf.style_node(p, fn() { pw_page_col })
              @sf.ask_card_node(p, fn(c) {
                c.box(fn(col) {
                  @sf.style_node(col, fn() { pw_page_col })
                  // Account title + separate status line + server/items line
                  col.box(fn(head) {
                    @sf.style_node(head, fn() { pw_head_col })
                    @sf.words_node(
                      head,
                      fn() { "Bitwarden · " + text(state(), "email") },
                      fn() { pw_page_title },
                    )
                    |> ignore
                    @sf.words_node(
                      head,
                      fn() {
                        let s = state()
                        if flag(s, "unlocked") {
                          let lock_at = pw_format_hm(number(s, "autoLockAt"))
                          if lock_at != "" {
                            @sf.t("web-pages.passwords.statusUnlockedUntil", args=[("time", lock_at)])
                          } else {
                            @sf.t("web-pages.passwords.statusUnlocked")
                          }
                        } else {
                          @sf.t("web-pages.passwords.statusLocked")
                        }
                      },
                      fn() { pw_page_status },
                    )
                    |> ignore
                    @sf.words_node(
                      head,
                      fn() {
                        let s = state()
                        if flag(s, "unlocked") {
                          text(s, "serverUrl") + " · " + @sf.t("web-pages.passwords.itemsCount", args=[("n", count(s, "itemCount").to_string())])
                        } else {
                          text(s, "serverUrl")
                        }
                      },
                      fn() { pw_page_note },
                    )
                    |> ignore
                  })
                  |> ignore
                  // Timeout selector
                  @sf.field_node(col, fn() { @sf.t("web-pages.passwords.timeout") }, fn(f) {
                    @sf.select_node(
                      f,
                      fn() { count(state(), "timeoutMinutes").to_string() },
                      fn() {
                        [5, 15, 30, 60].map(fn(n) {
                          (n.to_string(), @sf.t("web-pages.passwords.timeoutMinutes", args=[("n", n.to_string())]))
                        })
                      },
                      fn(v_str) {
                        let mins = match v_str {
                          "5" => 5
                          "30" => 30
                          "60" => 60
                          _ => 15
                        }
                        (core.call)(
                          "password.setSettings",
                          Json::object({
                            "workspace": Json::string(@signals.untracked(ws)),
                            "timeoutMinutes": Json::number(mins.to_double()),
                          }),
                          fn(res) {
                            match res {
                              Ok(_) => ()
                              Err(e) => (core.say)(@settings.error_text(e))
                            }
                          },
                        )
                      },
                      label=fn() { @sf.t("web-pages.passwords.timeout") },
                    )
                  })
                  // Unlock method (editable while unlocked; read-only note while locked)
                  col.show(fn() { flag(state(), "unlocked") }, fn(s) {
                    @sf.field_node(s, fn() { @sf.t("web-pages.passwords.unlockMethod") }, fn(f) {
                      @sf.select_node(
                        f,
                        fn() {
                          if pending_pin_change.get() {
                            "pin"
                          } else {
                            let m = text(state(), "unlockMethod")
                            if m == "" { "biometric" } else { m }
                          }
                        },
                        fn() {
                          [
                            ("biometric", @sf.t("web-pages.passwords.unlockBiometric")),
                            ("pin", @sf.t("web-pages.passwords.unlockPin")),
                            ("password", @sf.t("web-pages.passwords.unlockPassword")),
                          ]
                        },
                        fn(next_m) {
                          if next_m == "pin" {
                            pending_pin_change.set(true)
                          } else {
                            pending_pin_change.set(false)
                            change_pin_field.set("")
                            (core.call)(
                              "password.setSettings",
                              Json::object({
                                "workspace": Json::string(@signals.untracked(ws)),
                                "unlockMethod": Json::string(next_m),
                              }),
                              fn(res) {
                                match res {
                                  Ok(_) => ()
                                  Err(e) => (core.say)(@settings.error_text(e))
                                }
                              },
                            )
                          }
                        },
                        label=fn() { @sf.t("web-pages.passwords.unlockMethod") },
                      )
                    })
                    s.show(fn() { pending_pin_change.get() }, fn(ps) {
                      @sf.field_node(ps, fn() { @sf.t("web-pages.passwords.pin") }, fn(f) {
                        @sf.input_node(
                          f,
                          change_pin_field,
                          label=@sf.t("web-pages.passwords.pin"),
                          solid=true,
                          secret=true,
                        )
                        |> ignore
                      })
                      @sf.button_node(
                        ps,
                        fn() { @sf.t("web-pages.passwords.saveUnlockMethod") },
                        fn() {
                          (core.call)(
                            "password.setSettings",
                            Json::object({
                              "workspace": Json::string(@signals.untracked(ws)),
                              "unlockMethod": Json::string("pin"),
                              "pin": Json::string(change_pin_field.text()),
                            }),
                            fn(res) {
                              match res {
                                Ok(_) => {
                                  pending_pin_change.set(false)
                                  change_pin_field.set("")
                                }
                                Err(e) => (core.say)(@settings.error_text(e))
                              }
                            },
                          )
                        },
                        tone=Primary,
                      )
                      |> ignore
                    })
                  })
                  col.show(fn() { !flag(state(), "unlocked") }, fn(s) {
                    @sf.words_node(
                      s,
                      fn() {
                        @sf.t("web-pages.passwords.unlockMethod") + "：" +
                        pw_unlock_method_label(text(state(), "unlockMethod")) + " · " +
                        @sf.t("web-pages.passwords.unlockMethodLockedHint")
                      },
                      fn() { pw_page_note },
                    )
                    |> ignore
                  })
                  // Unlock controls when locked
                  col.show(fn() { !flag(state(), "unlocked") }, fn(s) {
                    s.show(fn() { flag(state(), "pinLockedOut") }, fn(u) {
                      @sf.words_node(u, fn() { @sf.t("web-pages.passwords.pinLockedOut") }, fn() { pw_page_note })
                      |> ignore
                    })
                    s.show(fn() { text(state(), "unlockMethod") == "pin" && !flag(state(), "pinLockedOut") }, fn(u) {
                      @sf.field_node(u, fn() { @sf.t("web-pages.passwords.pin") }, fn(f) {
                        @sf.input_node(
                          f,
                          unlock_pin_field,
                          label=@sf.t("web-pages.passwords.pin"),
                          solid=true,
                          secret=true,
                        )
                        |> ignore
                      })
                    })
                    s.show(fn() { text(state(), "unlockMethod") == "password" || flag(state(), "pinLockedOut") }, fn(u) {
                      @sf.field_node(u, fn() { @sf.t("web-pages.passwords.masterPassword") }, fn(f) {
                        @sf.input_node(
                          f,
                          unlock_pw_field,
                          label=@sf.t("web-pages.passwords.masterPassword"),
                          solid=true,
                          secret=true,
                        )
                        |> ignore
                      })
                    })
                  })
                  @sf.ask_buttons_node(col, fn(row) {
                    row.show(fn() { flag(state(), "unlocked") }, fn(s) {
                      @sf.button_node(
                        s,
                        fn() { @sf.t("web-pages.passwords.lockNow") },
                        fn() {
                          (core.call)(
                            "password.lock",
                            Json::object({ "workspace": Json::string(@signals.untracked(ws)) }),
                            fn(res) {
                              match res {
                                Ok(_) => ()
                                Err(e) => (core.say)(@settings.error_text(e))
                              }
                            },
                          )
                        },
                        card_words=true,
                      )
                      |> ignore
                    })
                    row.show(fn() { !flag(state(), "unlocked") }, fn(s) {
                      @sf.button_node(
                        s,
                        fn() { @sf.t("web-pages.passwords.unlock") },
                        fn() {
                          let params : Array[(String, Json)] = [
                            ("workspace", Json::string(@signals.untracked(ws))),
                          ]
                          let unlock_kind = text(@signals.untracked(state), "unlockMethod")
                          if unlock_kind == "pin" && unlock_pin_field.text() != "" {
                            params.push(("pin", Json::string(unlock_pin_field.text())))
                          } else if unlock_pw_field.text() != "" {
                            params.push(("masterPassword", Json::string(unlock_pw_field.text())))
                          }
                          (core.call)("password.unlock", Json::object(Map::from_array(params)), fn(res) {
                            match res {
                              Ok(_) => {
                                unlock_pin_field.set("")
                                unlock_pw_field.set("")
                              }
                              Err(e) => (core.say)(@settings.error_text(e))
                            }
                          })
                        },
                        tone=Primary,
                        card_words=true,
                      )
                      |> ignore
                    })
                    @sf.button_node(
                      row,
                      fn() { @sf.t("web-pages.passwords.disconnect") },
                      open_disconnect_confirm,
                      tone=Danger,
                      card_words=true,
                    )
                    |> ignore
                  })
                  |> ignore
                })
                |> ignore
              })
              |> ignore
              // Desktop-only 1Password provider section
              pw_onepassword_card_node(p, effective_op_status)
              // Use history card (requested / granted / uses / denied / withdrawn / expired)
              @sf.ask_card_node(p, fn(hc) {
                hc.box(fn(hcol) {
                  @sf.style_node(hcol, fn() { pw_page_col })
                  @sf.words_node(hcol, fn() { @sf.t("web-pages.passwords.historyTitle") }, fn() { pw_page_title })
                  |> ignore
                  hcol.show(fn() { items(state(), "history").is_empty() }, fn(s) {
                    @sf.words_node(s, fn() { @sf.t("web-pages.passwords.historyEmpty") }, fn() { pw_page_note })
                    |> ignore
                  })
                  hcol.each(
                    fn() { items(state(), "history") },
                    fn(row) { text(Some(row), "id") },
                    fn(r, row) {
                      r.box(fn(item_box) {
                        @sf.style_node(item_box, fn() { pw_hist_item })
                        @sf.words_node(
                          item_box,
                          fn() {
                            let cur = row.get()
                            let label = {
                              let mn = text(Some(cur), "matchedName")
                              if mn != "" { mn } else { text(Some(cur), "query") }
                            }
                            let st = match text(Some(cur), "status") {
                              "granted" => @sf.t("web-pages.passwords.historyStatusGranted")
                              "denied" => @sf.t("web-pages.passwords.historyStatusDenied")
                              "withdrawn" => @sf.t("web-pages.passwords.historyStatusWithdrawn")
                              "expired" => @sf.t("web-pages.passwords.historyStatusExpired")
                              _ => @sf.t("web-pages.passwords.historyStatusPending")
                            }
                            let parts : Array[String] = [label, st]
                            let prov = pw_history_provider_label(text(Some(cur), "provider"))
                            if prov != "" {
                              parts.push(prov)
                            }
                            let dec = number(Some(cur), "decidedAt")
                            let ts = if dec > 0.0 { dec } else { number(Some(cur), "at") }
                            let tm = pw_format_hm(ts)
                            if tm != "" {
                              parts.push(tm)
                            }
                            let ch = text(Some(cur), "chat")
                            if ch != "" {
                              parts.push(ch)
                            }
                            parts.join(" · ")
                          },
                          fn() { pw_page_title },
                        )
                        |> ignore
                        @sf.words_node(
                          item_box,
                          fn() {
                            let cur = row.get()
                            let uses = items(Some(cur), "uses")
                            if !uses.is_empty() {
                              let last = uses[uses.length() - 1]
                              let cmd = text(Some(last), "command")
                              let host = text(Some(last), "host")
                              let suffix = if host != "" { " (" + host + ")" } else { "" }
                              @sf.t("web-pages.passwords.historyUsesLabel", args=[("n", uses.length().to_string()), ("cmd", cmd + suffix)])
                            } else {
                              let reason = text(Some(cur), "reason")
                              if reason != "" {
                                @sf.t("web-pages.passwords.historyReasonLabel", args=[("reason", reason)])
                              } else {
                                let status = text(Some(cur), "status")
                                if status == "granted" || status == "pending" {
                                  @sf.t("web-pages.passwords.historyUnused")
                                } else {
                                  @sf.t("web-pages.passwords.historyNoDelivery")
                                }
                              }
                            }
                          },
                          fn() { pw_page_note },
                        )
                        |> ignore
                      })
                      |> ignore
                    },
                  )
                })
                |> ignore
              })
              |> ignore
            }
            _ => ()
          }
        },
      )
    },
  )
}
