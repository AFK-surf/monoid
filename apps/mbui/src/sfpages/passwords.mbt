// Settings › External passwords (Bitwarden + desktop 1Password CLI): connect, unlock, configure unlock method &
// timeout, view use history, and disconnect with confirmation. Gated by experimental `betaOnly` feature
// `passwordManagers`. Separate from the built-in vault, following `vault.mbt`'s native page_node / section_node /
// group_node / page_card_node / link_row_opens_node design system.

///|
// kept across runs: immutable style
let pw_form_col : @ui.Style = @ui.css("w=Full gap=S3")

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
fn pw_onepassword_section_node(b : @view.View, status : () -> String) -> Unit {
  @sf.section_node(b, fn() { @sf.t("web-pages.passwords.opTitle") }, fn(s) {
    @sf.group_node(s, fn(g) {
      g.pick(status, fn(p, st) {
        let (title_key, note_key, lacks) = match st {
          "ready" => ("web-pages.passwords.opReadyTitle", "web-pages.passwords.opReady", false)
          "notSignedIn" => ("web-pages.passwords.opNotSignedIn", "web-pages.passwords.opNotSignedInGuide", true)
          _ => ("web-pages.passwords.opNotInstalled", "web-pages.passwords.opNotInstalledGuide", true)
        }
        @sf.link_row_node(
          p,
          fn() { @sf.t(title_key) },
          fn() { () },
          note=fn() { @sf.t(note_key) },
          lacks~,
          goes=false,
          chevron=false,
        )
      })
    })
  })
}

///|
fn pw_history_note(cur : Json) -> String {
  let lines : Array[String] = []
  let prov = pw_history_provider_label(text(Some(cur), "provider"))
  let ch = text(Some(cur), "chat")
  if prov != "" && ch != "" {
    lines.push(prov + "，" + ch)
  } else if prov != "" {
    lines.push(prov)
  } else if ch != "" {
    lines.push(ch)
  }
  let uses = items(Some(cur), "uses")
  if !uses.is_empty() {
    let last = uses[uses.length() - 1]
    let cmd = text(Some(last), "command")
    let host = text(Some(last), "host")
    let suffix = if host != "" { " (" + host + ")" } else { "" }
    lines.push(@sf.t("web-pages.passwords.historyUsesLabel", args=[("n", uses.length().to_string()), ("cmd", cmd + suffix)]))
  } else {
    let reason = text(Some(cur), "reason")
    if reason != "" {
      lines.push(@sf.t("web-pages.passwords.historyReasonLabel", args=[("reason", reason)]))
    } else {
      let st = text(Some(cur), "status")
      if st == "granted" || st == "pending" {
        lines.push(@sf.t("web-pages.passwords.historyUnused"))
      } else {
        lines.push(@sf.t("web-pages.passwords.historyNoDelivery"))
      }
    }
  }
  lines.join("\n")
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

  let do_unlock = fn() {
    let params : Array[(String, Json)] = [("workspace", Json::string(@signals.untracked(ws)))]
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
  }

  v.reacts(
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
  v.reacts(fn() { flag(state(), "showDisconnectConfirm") }, fn(show) {
    if show && !confirm_opened.untracked() {
      confirm_opened.set(true)
      open_disconnect_confirm()
    }
  })

  let keys = @signals.computed(fn(_) {
    let s = state()
    if s is None {
      []
    } else if !flag(s, "available") {
      ["unavailable"]
    } else if flag(s, "connected") {
      let out : Array[String] = ["bitwarden"]
      if !flag(s, "unlocked") && (text(s, "unlockMethod") != "biometric" || flag(s, "pinLockedOut")) {
        out.push("unlock")
      }
      if pending_pin_change.get() && flag(s, "unlocked") {
        out.push("pin-change")
      }
      if effective_op_status() != "" {
        out.push("onepassword")
      }
      out.push("history")
      out.push("disconnect")
      out
    } else {
      let out : Array[String] = ["bitwarden-disconnected"]
      if effective_op_status() != "" {
        out.push("onepassword")
      }
      out
    }
  })

  @sf.page_node(
    v,
    fn() { @sf.t("web-pages.passwords.title") },
    on_back~,
    frame~,
    said?,
    width?,
    lead=fn() { @sf.t("web-pages.passwords.lead") },
    fn() { keys.get() },
    fn(b, key) {
      match key {
        "unavailable" =>
          @sf.page_card_node(b, fn(k) {
            @sf.card_lines_node(k, fn() { @sf.t("web-pages.passwords.title") }, words=fn() {
              @sf.t("web-pages.passwords.unavailable")
            })
          })
        "bitwarden-disconnected" =>
          @sf.section_node(b, fn() { "Bitwarden" }, fn(sec) {
            @sf.page_card_node(sec, footed=true, fn(k) {
              @sf.card_lines_node(
                k,
                fn() { @sf.t("web-pages.passwords.statusDisconnected") },
                words=fn() { @sf.t("web-pages.passwords.recommendSeparate") },
              )
              k.show(fn() { !show_form.get() && !flag(state(), "showConnectForm") }, fn(s) {
                @sf.card_foot_node(s, fn(row) {
                  @sf.button_node(
                    row,
                    fn() { @sf.t("web-pages.passwords.connect") },
                    fn() { show_form.set(true) },
                    tone=Primary,
                    card_words=true,
                  )
                  |> ignore
                })
              })
              k.show(fn() { show_form.get() || flag(state(), "showConnectForm") }, fn(fcol) {
                @sf.style_node(fcol, fn() { pw_form_col })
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
                  @sf.card_lines_node(s, fn() { "" }, note=fn() {
                    let local_msg = challenge_msg.get()
                    if local_msg != "" { local_msg } else { text(state(), "challengeMessage") }
                  })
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
                @sf.card_foot_node(fcol, fn(row) {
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
                          Ok(val) => {
                            let st = text(Some(val), "status")
                            if st == "twoFactor" || st == "newDevice" {
                              challenge_kind.set(st)
                              challenge_msg.set(text(Some(val), "message"))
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
                  @sf.button_node(
                    row,
                    fn() { @sf.t("web-pages.passwords.cancelConnect") },
                    fn() { show_form.set(false) },
                    tone=Ghost,
                    card_words=true,
                  )
                  |> ignore
                })
              })
            })
          })
        "bitwarden" =>
          @sf.section_node(b, fn() { "Bitwarden" }, fn(sec) {
            @sf.group_node(sec, fn(g) {
              // Row 1: Account status + Lock / Biometric unlock action (matches vault_do_row_node)
              g.pick(
                fn() {
                  if flag(state(), "unlocked") {
                    1
                  } else if text(state(), "unlockMethod") == "biometric" && !flag(state(), "pinLockedOut") {
                    2
                  } else {
                    0
                  }
                },
                fn(p, kind) {
                  match kind {
                    1 =>
                      @sf.link_row_node(
                        p,
                        fn() { text(state(), "email") },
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
                        strong=true,
                        note=fn() {
                          let lock_at = pw_format_hm(number(state(), "autoLockAt"))
                          if lock_at != "" {
                            @sf.t("web-pages.passwords.statusUnlockedUntil", args=[("time", lock_at)])
                          } else {
                            @sf.t("web-pages.passwords.statusUnlocked")
                          }
                        },
                        value=fn() { @sf.t("web-pages.passwords.lockNow") },
                        value_lit=true,
                        chevron=false,
                      )
                    2 =>
                      @sf.link_row_node(
                        p,
                        fn() { text(state(), "email") },
                        do_unlock,
                        strong=true,
                        note=fn() { @sf.t("web-pages.passwords.statusLocked") },
                        lacks=true,
                        value=fn() { @sf.t("web-pages.passwords.unlock") },
                        value_lit=true,
                        chevron=false,
                      )
                    _ =>
                      @sf.link_row_node(
                        p,
                        fn() { text(state(), "email") },
                        fn() { () },
                        strong=true,
                        note=fn() { @sf.t("web-pages.passwords.statusLocked") },
                        lacks=true,
                        goes=false,
                        chevron=false,
                      )
                  }
                },
              )
              // Row 2: Synced personal items & server URL
              @sf.link_row_node(
                g,
                fn() {
                  let s = state()
                  if flag(s, "unlocked") {
                    @sf.t("web-pages.passwords.itemsCount", args=[("n", count(s, "itemCount").to_string())])
                  } else {
                    @sf.t("web-pages.passwords.factServer")
                  }
                },
                fn() { () },
                note=fn() { text(state(), "serverUrl") },
                goes=false,
                chevron=false,
              )
              // Row 3: Auto-lock timeout (native @sf.pick popover, matching vault_lasts_row_node)
              @sf.link_row_opens_node(
                g,
                fn() { @sf.t("web-pages.passwords.timeout") },
                fn(row) {
                  let cur = count(@signals.untracked(state), "timeoutMinutes").to_string()
                  @sf.pick(
                    @sf.t("web-pages.passwords.timeout"),
                    [5, 15, 30, 60].map(fn(n) {
                      @sf.choice(
                        n.to_string(),
                        @sf.t("web-pages.passwords.timeoutMinutes", args=[("n", n.to_string())]),
                      )
                    }),
                    cur,
                    fn(picked) {
                      if picked != cur {
                        let mins = match picked {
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
                      }
                    },
                    from=Node(row),
                  )
                },
                value=fn() {
                  @sf.t(
                    "web-pages.passwords.timeoutMinutes",
                    args=[("n", count(state(), "timeoutMinutes").to_string())],
                  )
                },
              )
              // Row 4: Unlock method (native @sf.pick popover while unlocked; quiet info row while locked)
              g.pick(fn() { flag(state(), "unlocked") }, fn(p, is_unlocked) {
                if is_unlocked {
                  @sf.link_row_opens_node(
                    p,
                    fn() { @sf.t("web-pages.passwords.unlockMethod") },
                    fn(row) {
                      let cur = {
                        if pending_pin_change.untracked() {
                          "pin"
                        } else {
                          let m = text(@signals.untracked(state), "unlockMethod")
                          if m == "" { "biometric" } else { m }
                        }
                      }
                      @sf.pick(
                        @sf.t("web-pages.passwords.unlockMethod"),
                        [
                          @sf.choice("biometric", @sf.t("web-pages.passwords.unlockBiometric")),
                          @sf.choice("pin", @sf.t("web-pages.passwords.unlockPin")),
                          @sf.choice("password", @sf.t("web-pages.passwords.unlockPassword")),
                        ],
                        cur,
                        fn(next_m) {
                          if next_m == "pin" {
                            pending_pin_change.set(true)
                          } else {
                            pending_pin_change.set(false)
                            change_pin_field.set("")
                            if next_m != cur {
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
                          }
                        },
                        from=Node(row),
                      )
                    },
                    value=fn() {
                      let m = if pending_pin_change.get() { "pin" } else { text(state(), "unlockMethod") }
                      pw_unlock_method_label(m)
                    },
                  )
                } else {
                  @sf.link_row_node(
                    p,
                    fn() { @sf.t("web-pages.passwords.unlockMethod") },
                    fn() { () },
                    value=fn() { pw_unlock_method_label(text(state(), "unlockMethod")) },
                    note=fn() { @sf.t("web-pages.passwords.unlockMethodLockedHint") },
                    goes=false,
                    chevron=false,
                  )
                }
              })
            })
          })
        "unlock" =>
          @sf.page_card_node(b, footed=true, fn(k) {
            k.show(fn() { flag(state(), "pinLockedOut") }, fn(u) {
              @sf.card_lines_node(u, fn() { "" }, note=fn() { @sf.t("web-pages.passwords.pinLockedOut") })
            })
            k.show(fn() { text(state(), "unlockMethod") == "pin" && !flag(state(), "pinLockedOut") }, fn(u) {
              @sf.input_node(
                u,
                unlock_pin_field,
                placeholder=@sf.t("web-pages.passwords.pin"),
                solid=true,
                secret=true,
                card_words=true,
              )
              |> ignore
            })
            k.show(fn() { text(state(), "unlockMethod") == "password" || flag(state(), "pinLockedOut") }, fn(u) {
              @sf.input_node(
                u,
                unlock_pw_field,
                placeholder=@sf.t("web-pages.passwords.masterPassword"),
                solid=true,
                secret=true,
                card_words=true,
              )
              |> ignore
            })
            @sf.card_foot_node(k, fn(row) {
              @sf.button_node(
                row,
                fn() { @sf.t("web-pages.passwords.unlock") },
                do_unlock,
                tone=Primary,
                card_words=true,
              )
              |> ignore
            })
          })
        "pin-change" =>
          @sf.page_card_node(b, footed=true, fn(k) {
            @sf.card_lines_node(k, fn() { @sf.t("web-pages.passwords.unlockPin") })
            @sf.input_node(
              k,
              change_pin_field,
              placeholder=@sf.t("web-pages.passwords.pin"),
              solid=true,
              secret=true,
              card_words=true,
            )
            |> ignore
            @sf.card_foot_node(k, fn(row) {
              @sf.button_node(
                row,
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
                card_words=true,
              )
              |> ignore
              @sf.button_node(
                row,
                fn() { @sf.t("web-pages.passwords.cancelConnect") },
                fn() {
                  pending_pin_change.set(false)
                  change_pin_field.set("")
                },
                tone=Ghost,
                card_words=true,
              )
              |> ignore
            })
          })
        "onepassword" => pw_onepassword_section_node(b, effective_op_status)
        "history" =>
          @sf.section_node(b, fn() { @sf.t("web-pages.passwords.historyTitle") }, fn(sec) {
            @sf.group_node(sec, fn(g) {
              g.show(fn() { items(state(), "history").is_empty() }, fn(s) {
                @sf.link_row_node(
                  s,
                  fn() { @sf.t("web-pages.passwords.historyEmpty") },
                  fn() { () },
                  goes=false,
                  chevron=false,
                )
              })
              g.each(
                fn() { items(state(), "history") },
                fn(row) { text(Some(row), "id") },
                fn(r, row) {
                  @sf.link_row_node(
                    r,
                    fn() {
                      let cur = row.get()
                      let mn = text(Some(cur), "matchedName")
                      if mn != "" { mn } else { text(Some(cur), "query") }
                    },
                    fn() { () },
                    title_after=fn(a) {
                      @sf.row_tag_node(a, fn() {
                        match text(Some(row.get()), "status") {
                          "granted" => @sf.t("web-pages.passwords.historyStatusGranted")
                          "denied" => @sf.t("web-pages.passwords.historyStatusDenied")
                          "withdrawn" => @sf.t("web-pages.passwords.historyStatusWithdrawn")
                          "expired" => @sf.t("web-pages.passwords.historyStatusExpired")
                          _ => @sf.t("web-pages.passwords.historyStatusPending")
                        }
                      })
                    },
                    value=fn() {
                      let cur = row.get()
                      let dec = number(Some(cur), "decidedAt")
                      let ts = if dec > 0.0 { dec } else { number(Some(cur), "at") }
                      pw_format_hm(ts)
                    },
                    note=fn() { pw_history_note(row.get()) },
                    goes=false,
                    chevron=false,
                  )
                },
              )
            })
          })
        "disconnect" =>
          @sf.group_node(b, fn(g) {
            @sf.link_row_node(
              g,
              fn() { @sf.t("web-pages.passwords.disconnect") },
              open_disconnect_confirm,
              danger=true,
              chevron=false,
            )
          })
        _ => ()
      }
    },
  )
}
