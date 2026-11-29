// Settings › Password manager (Bitwarden): connect, unlock, configure unlock method & timeout, view pending requests,
// and disconnect. Gated by experimental `betaOnly` feature `passwordManagers`. Separate from the built-in vault.

///|
// kept across runs: immutable style
let pw_page_col : @ui.Style = @ui.css("w=Full gap=S3")

///|
// kept across runs: immutable style
let pw_hist_item : @ui.Style = @ui.css("w=Full gap=S0_5")

///|
// kept across runs: immutable style
let pw_page_row : @ui.Style = @ui.css("row w=Full gap=S2 align=ACenter")

///|
// kept across runs: immutable style
let pw_page_note : @ui.TextStyle = @ui.text_style(size=Caption, leading=L4_75, color=Muted, w=Full)

///|
// kept across runs: immutable style
let pw_page_title : @ui.TextStyle = @ui.text_style(size=Ui, leading=L5, weight=Medium, color=Fg, w=Full)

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

  let same_s = fn(a : String, b : String) { a == b }
  let show_form = @signals.signal(false)
  let auth_mode = @signals.signal("password", same=same_s)
  let unlock_method = @signals.signal("biometric", same=same_s)
  let challenge_kind = @signals.signal("", same=same_s)
  let challenge_msg = @signals.signal("", same=same_s)
  let busy = @signals.signal(false)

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
            "disconnected" =>
              @sf.ask_card_node(p, fn(c) {
                c.box(fn(col) {
                  @sf.style_node(col, fn() { pw_page_col })
                  @sf.words_node(col, fn() { "Bitwarden · " + @sf.t("web-pages.passwords.statusDisconnected") }, fn() { pw_page_title })
                  |> ignore
                  // Explicit recommendation to use a dedicated Bitwarden account
                  @sf.words_node(col, fn() { @sf.t("web-pages.passwords.recommendSeparate") }, fn() { pw_page_note })
                  |> ignore
                  col.show(fn() { !show_form.get() && !flag(state(), "showConnectForm") }, fn(s) {
                    @sf.button_node(
                      s,
                      fn() { @sf.t("web-pages.passwords.connect") },
                      fn() { show_form.set(true) },
                      tone=Primary,
                    )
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
                      fcol.show(fn() { challenge_kind.get() != "" }, fn(s) {
                        @sf.words_node(s, fn() { challenge_msg.get() }, fn() { pw_page_note }) |> ignore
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
                      fcol.box(fn(row) {
                        @sf.style_node(row, fn() { pw_page_row }, in_row=true)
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
                              if challenge_kind.untracked() == "newDevice" {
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
                        )
                        |> ignore
                        @sf.button_node(
                          row,
                          fn() { @sf.t("web-pages.passwords.cancelConnect") },
                          fn() { show_form.set(false) },
                        )
                        |> ignore
                      })
                      |> ignore
                  })
                })
                |> ignore
              })
              |> ignore
            "connected" => {
              @sf.ask_card_node(p, fn(c) {
                c.box(fn(col) {
                  @sf.style_node(col, fn() { pw_page_col })
                  @sf.words_node(
                    col,
                    fn() {
                      let s = state()
                      let st = if flag(s, "unlocked") {
                        @sf.t("web-pages.passwords.statusConnected")
                      } else {
                        @sf.t("web-pages.passwords.statusLocked")
                      }
                      "Bitwarden · " + text(s, "email") + " (" + st + ")"
                    },
                    fn() { pw_page_title },
                  )
                  |> ignore
                  @sf.words_node(
                    col,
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
                  col.box(fn(row) {
                    @sf.style_node(row, fn() { pw_page_row }, in_row=true)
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
                      )
                      |> ignore
                    })
                    @sf.button_node(
                      row,
                      fn() { @sf.t("web-pages.passwords.disconnect") },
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
                    |> ignore
                  })
                  |> ignore
                })
                |> ignore
              })
              |> ignore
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
                            label + " · " + st
                          },
                          fn() { pw_page_title },
                        )
                        |> ignore
                        @sf.words_node(
                          item_box,
                          fn() {
                            let cur = row.get()
                            let uses = items(Some(cur), "uses")
                            if uses.is_empty() {
                              text(Some(cur), "chat")
                            } else {
                              let last = uses[uses.length() - 1]
                              let cmd = text(Some(last), "command")
                              let host = text(Some(last), "host")
                              let suffix = if host != "" { " (" + host + ")" } else { "" }
                              @sf.t("web-pages.passwords.historyUses", args=[("n", uses.length().to_string())]) + " · " + cmd + suffix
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
