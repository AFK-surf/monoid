// Built-in client plugins (`设置 › 插件`, native apps only).
// Plugins are a general extensible surface for the app; currently Bitwarden is
// the sole built-in plugin (off by default), providing external vault credentials locally.

///|
/// Concise status label for the Bitwarden plugin from the `passwords` topic value.
pub fn bitwarden_plugin_status(v : Json?) -> String {
  if !flag(v, "enabled") {
    @sf.t("web-pages.plugins.state.off")
  } else if !flag(v, "connected") {
    @sf.t("web-pages.plugins.state.disconnected")
  } else if !flag(v, "unlocked") {
    @sf.t("web-pages.plugins.state.locked")
  } else {
    @sf.t("web-pages.plugins.state.unlocked", args=[("n", count(v, "itemCount").to_string())])
  }
}

///|
fn bw_act(
  core : Core,
  ws : String,
  name : String,
  params : Array[(String, Json)],
  what : String,
  then? : (Json) -> Unit,
) -> Unit {
  let all : Array[(String, Json)] = [("workspace", str(ws))]
  for p in params {
    all.push(p)
  }
  (core.call)("password." + name, obj(all), fn(res) {
    match res {
      Err(e) => (core.say)(@sf.t("android-misc.act.failed", args=[("what", what), ("error", error_text(e))]))
      Ok(said) =>
        match then {
          Some(f) => f(said)
          None => ()
        }
    }
  })
}

///|
fn bw_resolved_server_url(preset : String, custom_raw : String) -> String {
  match preset {
    "eu" => "https://vault.bitwarden.eu"
    "custom" => {
      let s = custom_raw.trim(chars=" \n\t").to_owned()
      if s == "" { "https://vault.bitwarden.com" } else { s }
    }
    _ => "https://vault.bitwarden.com"
  }
}

///|
fn bw_display_host(url : String) -> String {
  if url.has_prefix("https://") {
    url.unsafe_substring(start=8, end=url.length())
  } else if url.has_prefix("http://") {
    url.unsafe_substring(start=7, end=url.length())
  } else {
    url
  }
}

///|
/// Built-in plugins list page (`设置 › 插件`).
pub fn plugins_node(
  v : @view.View,
  core : Core,
  here : () -> Here,
  on_back~ : () -> Unit,
  frame~ : () -> PageFrame,
  said? : (@sf.PageSaid) -> Unit,
  width? : () -> Double,
  tips? : @sf.TipLayer,
) -> Unit {
  let ws = fn() { here().workspace }
  let view = fn() { (core.topic)("passwords", { "workspace": str(ws()) }).get().value }
  @sf.page_node(
    v,
    fn() { @sf.t("web-pages.plugins.title") },
    on_back~,
    frame~,
    said?,
    width?,
    tips?,
    lead=fn() { @sf.t("web-pages.plugins.lead") },
    fn() { ["builtin"] },
    fn(b, _key) {
      @sf.group_node(b, fn(g) {
        @sf.row_box_node(
          g,
          fn() { @sf.t("web-pages.plugins.bitwarden.name") },
          press=fn() { (core.push)(Plugin("bitwarden")) },
          fn(r) {
            r.icon("shield-check")
            r.title()
            r.note(fn() { @sf.t("web-pages.plugins.bitwarden.summary") })
            r.value(fn() { bitwarden_plugin_status(view()) })
            r.chevron()
          },
        )
      })
    },
  )
}

///|
/// Built-in plugin detail page (`设置 › 插件 › Bitwarden`).
pub fn plugin_detail_node(
  v : @view.View,
  core : Core,
  here : () -> Here,
  plugin_id : String,
  on_back~ : () -> Unit,
  frame~ : () -> PageFrame,
  said? : (@sf.PageSaid) -> Unit,
  width? : () -> Double,
  tips? : @sf.TipLayer,
) -> Unit {
  ignore(plugin_id)
  let ws = fn() { here().workspace }
  let view = fn() { (core.topic)("passwords", { "workspace": str(ws()) }).get().value }
  let keys = @signals.computed(fn(_) {
    let pv = view()
    let out : Array[String] = []
    if !flag(pv, "enabled") {
      out.push("toggle")
      out.push("off-note")
    } else if !flag(pv, "connected") {
      out.push("toggle")
      out.push("connect")
    } else {
      out.push("status")
      if !flag(pv, "unlocked") {
        out.push("unlock")
      }
      out.push("settings")
      if !items(pv, "history").is_empty() {
        out.push("history")
      }
    }
    out
  })
  @sf.page_node(
    v,
    fn() { @sf.t("web-pages.plugins.bitwarden.name") },
    on_back~,
    frame~,
    said?,
    width?,
    tips?,
    lead=fn() { @sf.t("web-pages.plugins.bitwarden.lead") },
    fn() { keys.get() },
    fn(b, key) {
      match key {
        "toggle" =>
          @sf.group_node(b, fn(g) {
            @sf.switch_row_node(
              g,
              fn() { @sf.t("web-pages.plugins.bitwarden.enableLabel") },
              fn() { flag(view(), "enabled") },
              fn(on) {
                bw_act(
                  core,
                  @signals.untracked(ws),
                  "setEnabled",
                  [("enabled", Json::boolean(on))],
                  @sf.t("web-pages.plugins.bitwarden.enableLabel"),
                )
              },
            )
          })
        "off-note" =>
          @sf.page_note_node(b, fn() { @sf.t("web-pages.plugins.bitwarden.offNote") })
        "connect" => bw_connect_card_node(b, core, ws)
        "status" => bw_status_card_node(b, core, ws, view)
        "unlock" => bw_unlock_card_node(b, core, ws, view)
        "settings" => bw_settings_group_node(b, core, ws, view)
        "history" => bw_history_section_node(b, view)
        _ => ()
      }
    },
  )
}

///|
fn bw_connect_card_node(b : @view.View, core : Core, ws : () -> String) -> Unit {
  let bw_server_preset : @signals.Signal[String] = @signals.signal("us")
  let bw_use_apikey : @signals.Signal[Bool] = @signals.signal(false)
  let bw_verify_kind : @signals.Signal[String] = @signals.signal("")
  let bw_2fa_provider : @signals.Signal[String] = @signals.signal("0")
  let bw_server_field : @ui.Field = @ui.Field::new()
  let bw_email_field : @ui.Field = @ui.Field::new()
  let bw_master_field : @ui.Field = @ui.Field::new()
  let bw_client_id_field : @ui.Field = @ui.Field::new()
  let bw_client_secret_field : @ui.Field = @ui.Field::new()
  let bw_2fa_field : @ui.Field = @ui.Field::new()
  let pill_out = @sf.card_foot_in(@sf.button_height()) - @sf.card_pad
  let pill_wrap = fn(parent : @view.View, make : (@view.View) -> Unit) {
    parent.box(fn(w) {
      w.margin(Is((pill_out, 0.0, pill_out, 0.0))) |> ignore
      make(w)
    })
    |> ignore
  }
  @sf.page_card_node(b, footed=true, fn(k) {
    @sf.card_lines_node(
      k,
      fn() { @sf.t("web-pages.plugins.bitwarden.connect") },
      note=fn() { @sf.t("web-pages.plugins.bitwarden.separateNote") },
    )
    @sf.field_node(k, fn() { @sf.t("web-pages.plugins.bitwarden.server") }, fn(f) {
      pill_wrap(f, fn(w) {
        w.box(fn(line) {
          line.row(Is(true)) |> ignore
          line.box(fn(slot) {
            @sf.segmented_node(
              slot,
              fn() {
                [
                  @sf.t("web-pages.plugins.bitwarden.serverUs"),
                  @sf.t("web-pages.plugins.bitwarden.serverEu"),
                  @sf.t("web-pages.plugins.bitwarden.serverCustom"),
                ]
              },
              fn() {
                match bw_server_preset.get() {
                  "eu" => 1
                  "custom" => 2
                  _ => 0
                }
              },
              fn(i) {
                bw_server_preset.set(
                  match i {
                    1 => "eu"
                    2 => "custom"
                    _ => "us"
                  },
                )
              },
            )
          })
          |> ignore
        })
        |> ignore
      })
    })
    k.show(fn() { bw_server_preset.get() == "custom" }, fn(s) {
      pill_wrap(s, fn(w) {
        @sf.input_node(
          w,
          bw_server_field,
          placeholder=@sf.t("web-pages.plugins.bitwarden.serverPlaceholder"),
          solid=true,
          card_words=true,
        )
        |> ignore
      })
    })
    @sf.field_node(k, fn() { @sf.t("web-pages.plugins.bitwarden.email") }, fn(f) {
      pill_wrap(f, fn(w) {
        @sf.input_node(w, bw_email_field, placeholder="lin@example.com", solid=true, card_words=true) |> ignore
      })
    })
    @sf.field_node(k, fn() { @sf.t("web-pages.plugins.bitwarden.masterPassword") }, fn(f) {
      pill_wrap(f, fn(w) {
        @sf.input_node(w, bw_master_field, placeholder="••••••••", secret=true, solid=true, card_words=true) |> ignore
      })
    })
    k.show(fn() { bw_use_apikey.get() }, fn(s) {
      @sf.field_node(s, fn() { @sf.t("web-pages.plugins.bitwarden.clientId") }, fn(f) {
        pill_wrap(f, fn(w) {
          @sf.input_node(w, bw_client_id_field, placeholder="user.xxxxxxxx-xxxx-...", solid=true, card_words=true) |> ignore
        })
      })
      @sf.field_node(s, fn() { @sf.t("web-pages.plugins.bitwarden.clientSecret") }, fn(f) {
        pill_wrap(f, fn(w) {
          @sf.input_node(w, bw_client_secret_field, placeholder="••••••••", secret=true, solid=true, card_words=true) |> ignore
        })
      })
    })
    k.show(fn() { bw_verify_kind.get() != "" }, fn(s) {
      @sf.field_node(s, fn() { @sf.t("web-pages.plugins.bitwarden.twoFactorCode") }, fn(f) {
        pill_wrap(f, fn(w) {
          @sf.input_node(w, bw_2fa_field, placeholder="123456", solid=true, card_words=true) |> ignore
        })
      })
    })
    @sf.card_foot_node(k, fn(f) {
      @sf.button_node(
        f,
        fn() { @sf.t("web-pages.plugins.bitwarden.connect") },
        fn() {
          let mode = if bw_use_apikey.untracked() { "apiKey" } else { "password" }
          let params : Array[(String, Json)] = [
            ("serverUrl", str(bw_resolved_server_url(bw_server_preset.untracked(), bw_server_field.text()))),
            ("authMode", str(mode)),
            ("email", str(bw_email_field.text().trim(chars=" \n\t").to_owned())),
            ("masterPassword", str(bw_master_field.text())),
            ("unlockMethod", str("biometric")),
          ]
          if mode == "apiKey" {
            params.push(("clientId", str(bw_client_id_field.text().trim(chars=" \n\t").to_owned())))
            params.push(("clientSecret", str(bw_client_secret_field.text().trim(chars=" \n\t").to_owned())))
          }
          let code = bw_2fa_field.text().trim(chars=" \n\t").to_owned()
          if code != "" {
            if bw_verify_kind.untracked() == "newDevice" {
              params.push(("newDeviceOtp", str(code)))
            } else {
              params.push(("twoFactorProvider", str(bw_2fa_provider.untracked())))
              params.push(("twoFactorToken", str(code)))
            }
          }
          bw_act(
            core,
            @signals.untracked(ws),
            "connect",
            params,
            @sf.t("web-pages.plugins.bitwarden.connect"),
            then=fn(said) {
              let st = text(Some(said), "status")
              if st == "twoFactor" {
                let provs = strings(Some(said), "providers")
                bw_2fa_provider.set(if provs.length() > 0 { provs[0] } else { "0" })
                bw_verify_kind.set("twoFactor")
                let msg = text(Some(said), "message")
                if msg != "" {
                  (core.say)(msg)
                }
              } else if st == "newDevice" {
                bw_verify_kind.set("newDevice")
                let msg = text(Some(said), "message")
                if msg != "" {
                  (core.say)(msg)
                }
              } else {
                bw_verify_kind.set("")
                bw_master_field.follow("")
                bw_client_secret_field.follow("")
                bw_2fa_field.follow("")
              }
            },
          )
        },
        tone=Primary,
        busy=fn() { is_doing(core, ["password.connect"], [("workspace", ws())]) },
        card_words=true,
      )
      |> ignore
      @sf.button_node(
        f,
        fn() {
          if bw_use_apikey.get() {
            @sf.t("web-pages.plugins.bitwarden.authPassword")
          } else {
            @sf.t("web-pages.plugins.bitwarden.authApiKey")
          }
        },
        fn() { bw_use_apikey.set(!bw_use_apikey.untracked()) },
        tone=Ghost,
        card_words=true,
      )
      |> ignore
    })
  })
}

///|
fn bw_status_card_node(b : @view.View, core : Core, ws : () -> String, view : () -> Json?) -> Unit {
  @sf.page_card_node(b, footed=true, fn(k) {
    @sf.card_lines_node(
      k,
      fn() { text(view(), "email") },
      words=fn() { bitwarden_plugin_status(view()) },
      note=fn() { bw_display_host(text(view(), "serverUrl")) },
    )
    k.show(fn() { flag(view(), "unlocked") }, fn(s) {
      @sf.card_foot_node(s, fn(f) {
        @sf.button_node(
          f,
          fn() { @sf.t("web-pages.plugins.bitwarden.sync") },
          fn() { bw_act(core, @signals.untracked(ws), "sync", [], @sf.t("web-pages.plugins.bitwarden.sync")) },
          tone=Primary,
          busy=fn() { is_doing(core, ["password.sync"], [("workspace", ws())]) },
          card_words=true,
        )
        |> ignore
        @sf.button_node(
          f,
          fn() { @sf.t("web-pages.plugins.bitwarden.lock") },
          fn() { bw_act(core, @signals.untracked(ws), "lock", [], @sf.t("web-pages.plugins.bitwarden.lock")) },
          tone=Ghost,
          card_words=true,
        )
        |> ignore
      })
    })
  })
}

///|
fn bw_unlock_card_node(b : @view.View, core : Core, ws : () -> String, view : () -> Json?) -> Unit {
  let bw_unlock_pin_field : @ui.Field = @ui.Field::new()
  let bw_unlock_master_field : @ui.Field = @ui.Field::new()
  let pill_out = @sf.card_foot_in(@sf.button_height()) - @sf.card_pad
  @sf.page_card_node(b, footed=true, fn(k) {
    @sf.card_lines_node(
      k,
      fn() { @sf.t("web-pages.plugins.bitwarden.unlock") },
      note=fn() { @sf.t("web-pages.plugins.bitwarden.ask.lockedHint") },
    )
    k.show(fn() { text(view(), "unlockMethod") == "pin" && !flag(view(), "pinLockedOut") }, fn(s) {
      s.margin(Is((pill_out, 0.0, pill_out, 0.0))) |> ignore
      @sf.input_node(
        s,
        bw_unlock_pin_field,
        placeholder=@sf.t("web-pages.plugins.bitwarden.pinPlaceholder"),
        secret=true,
        solid=true,
        card_words=true,
      )
      |> ignore
    })
    k.show(fn() { text(view(), "unlockMethod") == "password" || flag(view(), "pinLockedOut") }, fn(s) {
      s.margin(Is((pill_out, 0.0, pill_out, 0.0))) |> ignore
      @sf.input_node(
        s,
        bw_unlock_master_field,
        placeholder=@sf.t("web-pages.plugins.bitwarden.masterPassword"),
        secret=true,
        solid=true,
        card_words=true,
      )
      |> ignore
    })
    @sf.card_foot_node(k, fn(f) {
      @sf.button_node(
        f,
        fn() { @sf.t("web-pages.plugins.bitwarden.unlock") },
        fn() {
          let pv = @signals.untracked(view)
          let unlock_kind = text(pv, "unlockMethod")
          let locked_out = flag(pv, "pinLockedOut")
          let params : Array[(String, Json)] = []
          if unlock_kind == "password" || locked_out {
            params.push(("masterPassword", str(bw_unlock_master_field.text())))
          } else if unlock_kind == "pin" {
            params.push(("pin", str(bw_unlock_pin_field.text())))
          }
          bw_act(
            core,
            @signals.untracked(ws),
            "unlock",
            params,
            @sf.t("web-pages.plugins.bitwarden.unlock"),
            then=fn(_) {
              bw_unlock_pin_field.follow("")
              bw_unlock_master_field.follow("")
            },
          )
        },
        tone=Primary,
        busy=fn() { is_doing(core, ["password.unlock"], [("workspace", ws())]) },
        card_words=true,
      )
      |> ignore
    })
  })
}

///|
fn bw_settings_group_node(b : @view.View, core : Core, ws : () -> String, view : () -> Json?) -> Unit {
  let timeout_val = fn() {
    let m = count(view(), "timeoutMinutes")
    if m > 0 { m.to_string() } else { "15" }
  }
  let timeout_label = fn(n : String) {
    @sf.t("web-pages.plugins.bitwarden.timeoutMinutes", args=[("n", n)])
  }
  // Single cohesive settings group: Enable switch + Auto-lock picker + Disconnect
  @sf.group_node(b, fn(g) {
    @sf.switch_row_node(
      g,
      fn() { @sf.t("web-pages.plugins.bitwarden.enableLabel") },
      fn() { flag(view(), "enabled") },
      fn(on) {
        bw_act(
          core,
          @signals.untracked(ws),
          "setEnabled",
          [("enabled", Json::boolean(on))],
          @sf.t("web-pages.plugins.bitwarden.enableLabel"),
        )
      },
    )
    let row_ref : Ref[@view.View?] = Ref(None)
    let r = g.box(fn(box) {
      @sf.link_row_node(
        box,
        fn() { @sf.t("web-pages.plugins.bitwarden.timeout") },
        fn() {
          let cur = @signals.untracked(timeout_val)
          let opts : Array[@sf.Choice] = ["5", "15", "30", "60"].map(fn(m) {
            @sf.choice(m, timeout_label(m))
          })
          let from : @sf.Beside = match row_ref.val {
            Some(v) => @sf.Beside::Node(v)
            None => @sf.Beside::At(0.0, 0.0, 0.0, 0.0)
          }
          @sf.pick(
            @sf.t("web-pages.plugins.bitwarden.timeout"),
            opts,
            cur,
            fn(mins) {
              let n = match mins {
                "5" => 5.0
                "30" => 30.0
                "60" => 60.0
                _ => 15.0
              }
              bw_act(
                core,
                @signals.untracked(ws),
                "setSettings",
                [("timeoutMinutes", Json::number(n))],
                @sf.t("web-pages.plugins.bitwarden.timeout"),
              )
            },
            from~,
            search=false,
          )
        },
        value=fn() { timeout_label(timeout_val()) },
      )
    })
    row_ref.val = Some(r)
    let folder_row_ref : Ref[@view.View?] = Ref(None)
    let folder_val = fn() { text(view(), "folderName") }
    let folder_label = fn(name : String) {
      if name == "" {
        @sf.t("web-pages.plugins.bitwarden.folderAll")
      } else {
        name
      }
    }
    let fr = g.box(fn(box) {
      @sf.link_row_node(
        box,
        fn() { @sf.t("web-pages.plugins.bitwarden.folder") },
        fn() {
          let pv = @signals.untracked(view)
          let cur = text(pv, "folderName")
          let available_folders = strings(pv, "folders")
          if !flag(pv, "unlocked") && available_folders.is_empty() && cur == "" {
            (core.say)(@sf.t("web-pages.plugins.bitwarden.folderUnlockHint"))
            return
          }
          let opts : Array[@sf.Choice] = [@sf.choice("", folder_label(""))]
          let seen_cur = cur == ""
          let mut has_cur = seen_cur
          for name in available_folders {
            if name == cur {
              has_cur = true
            }
            opts.push(@sf.choice(name, name))
          }
          if !has_cur {
            opts.push(@sf.choice(cur, cur))
          }
          let from : @sf.Beside = match folder_row_ref.val {
            Some(v) => @sf.Beside::Node(v)
            None => @sf.Beside::At(0.0, 0.0, 0.0, 0.0)
          }
          @sf.pick(
            @sf.t("web-pages.plugins.bitwarden.folder"),
            opts,
            cur,
            fn(picked) {
              bw_act(
                core,
                @signals.untracked(ws),
                "setSettings",
                [("folderName", str(picked))],
                @sf.t("web-pages.plugins.bitwarden.folder"),
              )
            },
            from~,
            search=opts.length() > 6,
          )
        },
        value=fn() { folder_label(folder_val()) },
      )
    })
    folder_row_ref.val = Some(fr)
    // What a login's URI kept without its own match detection follows on a site's sign-in card (Bitwarden keeps the
    // account's default in each of its clients, not in a sync): the base domain unless set otherwise, as Bitwarden's.
    let match_row_ref : Ref[@view.View?] = Ref(None)
    let match_label = fn(m : String) {
      match m {
        "1" => @sf.t("web-pages.plugins.bitwarden.matchHost")
        "2" => @sf.t("web-pages.plugins.bitwarden.matchStartsWith")
        "3" => @sf.t("web-pages.plugins.bitwarden.matchExact")
        "4" => @sf.t("web-pages.plugins.bitwarden.matchRegex")
        "5" => @sf.t("web-pages.plugins.bitwarden.matchNever")
        _ => @sf.t("web-pages.plugins.bitwarden.matchDomain")
      }
    }
    let match_val = fn() { count(view(), "defaultMatch").to_string() }
    let mr = g.box(fn(box) {
      @sf.link_row_node(
        box,
        fn() { @sf.t("web-pages.plugins.bitwarden.defaultMatch") },
        fn() {
          let cur = @signals.untracked(match_val)
          let opts : Array[@sf.Choice] = ["0", "1", "2", "3", "4", "5"].map(fn(m) { @sf.choice(m, match_label(m)) })
          let from : @sf.Beside = match match_row_ref.val {
            Some(v) => @sf.Beside::Node(v)
            None => @sf.Beside::At(0.0, 0.0, 0.0, 0.0)
          }
          @sf.pick(
            @sf.t("web-pages.plugins.bitwarden.defaultMatch"),
            opts,
            cur,
            fn(picked) {
              let n = match picked {
                "1" => 1.0
                "2" => 2.0
                "3" => 3.0
                "4" => 4.0
                "5" => 5.0
                _ => 0.0
              }
              bw_act(
                core,
                @signals.untracked(ws),
                "setSettings",
                [("defaultMatch", Json::number(n))],
                @sf.t("web-pages.plugins.bitwarden.defaultMatch"),
              )
            },
            from~,
            search=false,
          )
        },
        value=fn() { match_label(match_val()) },
      )
    })
    match_row_ref.val = Some(mr)
    @sf.link_row_node(
      g,
      fn() { @sf.t("web-pages.plugins.bitwarden.disconnect") },
      fn() {
        @sf.confirm(
          @sf.t("web-pages.plugins.bitwarden.disconnect"),
          @sf.t("web-pages.plugins.bitwarden.disconnectBody"),
          @sf.t("web-pages.plugins.bitwarden.disconnectConfirm"),
          danger=true,
          fn() { bw_act(core, @signals.untracked(ws), "disconnect", [], @sf.t("web-pages.plugins.bitwarden.disconnect")) },
        )
      },
      danger=true,
      chevron=false,
    )
  })
}

///|
fn bw_history_section_node(b : @view.View, view : () -> Json?) -> Unit {
  @sf.section_node(b, fn() { @sf.t("web-pages.plugins.bitwarden.history") }, fn(s) {
    @sf.group_node(s, fn(g) {
      let hist_by = g.keyed_by(fn() { items(view(), "history") }, fn(h) { text(Some(h), "id") })
      g.each(fn() { items(view(), "history").map(fn(h) { text(Some(h), "id") }) }, fn(id) { id }, fn(row, id) {
        let id = id.untracked()
        let item = fn() { hist_by.get(id) }
        @sf.link_row_node(
          row,
          fn() {
            let h = item()
            let m = text(h, "matchedName")
            if m != "" { m } else { text(h, "query") }
          },
          fn() { () },
          value=fn() {
            match text(item(), "status") {
              "granted" => @sf.t("web-pages.plugins.bitwarden.ask.granted")
              "denied" => @sf.t("web-pages.plugins.bitwarden.ask.denied")
              _ => @sf.t("web-pages.plugins.bitwarden.ask.expired")
            }
          },
          goes=false,
          chevron=false,
        )
      })
    })
  })
}
