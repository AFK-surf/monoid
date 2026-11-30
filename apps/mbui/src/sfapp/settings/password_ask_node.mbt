// Liquid Glass Bitwarden plugin approval card (`$.passwordAsk`), matching the finalized
// single-layer iOS 27 Liquid Glass Credential Pass design from `vault_ask_node.mbt`:
// - Two-tier hero (`从 Bitwarden 取用` kicker + bold item name) + top-right concentric `×`
// - Hairline-separated key-value receipt rows (`发往` / `方式`)
// - Full-bleed hairline divider + `允许` Primary button + bottom-right concentric `i` command toggle

///|
// kept across runs: immutable style value
let pw_receipt_row : @ui.Style = @ui.css("row w=Full justify=JBetween align=ACenter gap=S12")

///|
// kept across runs: immutable style value
let pw_receipt_key : @ui.TextStyle = @ui.text_style(size=Meta, leading=L4, color=Muted)

///|
// kept across runs: immutable style value
let pw_receipt_val : @ui.TextStyle = @ui.text_style(size=Meta, leading=L4, color=Fg)

///|
/// Liquid Glass approval card for a Bitwarden plugin secret request in a chat.
pub fn password_card_node(
  v : @view.View,
  core : Core,
  ws : () -> String,
  request : () -> String,
  query : () -> String,
  reason : () -> String,
  how_text : () -> String,
  command : () -> String,
  answer : () -> String,
  matched_id : () -> String,
  matched_name : () -> String,
  ended : () -> (String, String)?,
) -> Unit {
  let pw_card_pending : @sf.LiveMap[String, Bool] = @sf.LiveMap::new()
  let show_cmd : @signals.Signal[Bool] = @signals.signal(false)
  let can_deny = fn() {
    ended() is None && answer() != "elsewhere" && answer() != "decided"
  }
  let under = fn() {
    let r = request()
    pw_card_pending.get(r) is Some(_) || is_doing(core, ["password.approve", "password.deny", "password.sync"], [("workspace", ws())])
  }
  let deny = fn() {
    let r = @signals.untracked(request)
    pw_card_pending[r] = false
    (core.call)("password.deny", obj([("workspace", str(@signals.untracked(ws))), ("request", str(r))]), fn(res) {
      pw_card_pending.remove(r)
      match res {
        Err(e) =>
          (core.say)(fill("android-misc.act.failed", [("what", tr("web-pages.plugins.bitwarden.ask.deny")), ("error", error_text(e))]))
        Ok(_) => ()
      }
    })
  }
  let approve = fn() {
    let r = @signals.untracked(request)
    let item_id = @signals.untracked(matched_id)
    pw_card_pending[r] = true
    let params : Array[(String, Json)] = [("workspace", str(@signals.untracked(ws))), ("request", str(r)), ("provider", str("bitwarden"))]
    if item_id != "" {
      params.push(("itemId", str(item_id)))
    }
    (core.call)("password.approve", obj(params), fn(res) {
      pw_card_pending.remove(r)
      match res {
        Err(e) =>
          (core.say)(fill("android-misc.act.failed", [("what", tr("web-pages.plugins.bitwarden.ask.approve")), ("error", error_text(e))]))
        Ok(_) => ()
      }
    })
  }
  vault_pass_card_node(v, fn(k) {
    k.box(fn(w) {
      @sf.style_node(w, fn() { @sf.ask_what })
      w.padding(Is((@sf.card_pad, 18.0, @sf.card_pad, 12.0))) |> ignore
      // 1. Two-tier credential hero + concentric top-right `×`
      w.box(fn(head) {
        @sf.style_node(head, fn() { vault_head_wrap }, in_row=true)
        head.box(fn(title_col) {
          @sf.style_node(title_col, fn() { vault_head_title })
          @sf.words_node(
            title_col,
            fn() { tr("web-pages.plugins.bitwarden.ask.fromBitwarden") },
            fn() { @sf.ask_note },
          )
          |> ignore
          @sf.words_node(
            title_col,
            fn() {
              let m = matched_name()
              if m != "" { m } else { query() }
            },
            fn() { vault_pass_hero },
          )
          |> ignore
        })
        |> ignore
        head.show(can_deny, fn(s) {
          @sf.action_box_node(s, fn() { tr("web-pages.plugins.bitwarden.ask.deny") }, fn(_) { deny() }, disabled=under, fn(b) {
            @sf.style_node(b, fn() { if @sf.lit_node(b) && !under() { vault_dismiss_lit } else { vault_dismiss_style } }, in_row=true)
            b.pick(fn() { pw_card_pending.get(request()) == Some(false) }, fn(m, spins) {
              if spins {
                @sf.spinner_node(m, size=14.0) |> ignore
              } else {
                @sf.icon_node(m, "close", 14.0, By(fn() { @sf.theme().p.muted })) |> ignore
              }
            })
          })
          |> ignore
        })
      })
      |> ignore
      // 2. Reason line
      w.show(fn() { reason() != "" }, fn(s) {
        @sf.words_node(s, reason, fn() { @sf.ask_note }) |> ignore
      })
      // 3. Hairline-separated key-value receipt rows (`发往` / `方式`)
      w.box(fn(receipt) {
        receipt.width_share(Is(1.0)).gap(Is(8.0)).margin(Is((0.0, 6.0, 0.0, 0.0))) |> ignore
        receipt.box(fn(sep) {
          sep.width_share(Is(1.0)).height(Is(Some(0.5))).ground(By(fn() { @sf.rule_color() })).margin(Is((0.0, 0.0, 0.0, 4.0))) |> ignore
        })
        |> ignore
        receipt.show(fn() { how_text() != "" }, fn(r) {
          @sf.style_node(r, fn() { pw_receipt_row }, in_row=true)
          @sf.words_node(r, fn() { tr("web-pages.plugins.bitwarden.ask.targetLabel") }, fn() { pw_receipt_key }) |> ignore
          vault_runs_node(r, fn() { [@ui.span(how_text(), mono=true)] }, pw_receipt_val) |> ignore
        })
        receipt.box(fn(r) {
          @sf.style_node(r, fn() { pw_receipt_row }, in_row=true)
          @sf.words_node(r, fn() { tr("web-pages.plugins.bitwarden.ask.usageLabel") }, fn() { pw_receipt_key }) |> ignore
          @sf.words_node(r, fn() { tr("web-pages.plugins.bitwarden.ask.usageOnce") }, fn() { pw_receipt_val }) |> ignore
        })
        |> ignore
      })
      |> ignore
      // 4. Optional command details revealed by tapping bottom-right `i`
      w.show(fn() { show_cmd.get() && command() != "" }, fn(s) {
        s.margin(Is((0.0, 6.0, 0.0, 0.0))) |> ignore
        @sf.words_node(s, command, fn() { ask_command }) |> ignore
      })
      // 5. Actionable hint when configured folder is missing or excludes the requested item
      w.show(fn() { ended() is None && (answer() == "folderMissing" || answer() == "outsideFolder") }, fn(s) {
        s.margin(Is((0.0, 6.0, 0.0, 0.0))) |> ignore
        @sf.words_node(
          s,
          fn() {
            if answer() == "folderMissing" {
              tr("web-pages.plugins.bitwarden.ask.folderMissingHint")
            } else {
              tr("web-pages.plugins.bitwarden.ask.outsideFolderHint")
            }
          },
          fn() { @sf.ask_note },
        )
        |> ignore
      })
    })
    |> ignore
    answered_in_place_node(
      k,
      fn() {
        ended().map(fn(e) {
          let label : String = match e.0 {
            "granted" => tr("web-pages.plugins.bitwarden.ask.granted")
            "denied" => tr("web-pages.plugins.bitwarden.ask.denied")
            _ => tr("web-pages.plugins.bitwarden.ask.expired")
          }
          (e.0 == "granted", [@ui.span(if e.1 != "" { label + " (" + e.1 + ")" } else { label })])
        })
      },
      fn(a) {
        vault_pass_tray_node(a, fn(tray) {
          tray.box(fn(foot_row) {
            @sf.style_node(foot_row, fn() { @sf.ask_foot.then(@ui.css("w=Full justify=JBetween align=ACenter")) }, in_row=true)
            foot_row.pick(answer, fn(p, ans) {
              @sf.style_node(p, fn() { @sf.ask_foot }, in_row=true)
              match ans {
                "disabled" =>
                  @sf.button_node(
                    p,
                    fn() { tr("web-pages.plugins.bitwarden.ask.enable") },
                    fn() { (core.push)(Plugin("bitwarden")) },
                    tone=Primary,
                    card_words=true,
                  )
                  |> ignore
                "disconnected" =>
                  @sf.button_node(
                    p,
                    fn() { tr("web-pages.plugins.bitwarden.ask.connect") },
                    fn() { (core.push)(Plugin("bitwarden")) },
                    tone=Primary,
                    card_words=true,
                  )
                  |> ignore
                "locked" =>
                  @sf.button_node(
                    p,
                    fn() { tr("web-pages.plugins.bitwarden.ask.unlock") },
                    fn() { (core.push)(Plugin("bitwarden")) },
                    tone=Primary,
                    card_words=true,
                  )
                  |> ignore
                "folderMissing" | "outsideFolder" =>
                  @sf.button_node(
                    p,
                    fn() { tr("web-pages.plugins.bitwarden.ask.openSettings") },
                    fn() { (core.push)(Plugin("bitwarden")) },
                    tone=Ghost,
                    card_words=true,
                  )
                  |> ignore
                "notFound" =>
                  @sf.button_node(
                    p,
                    fn() { tr("web-pages.plugins.bitwarden.ask.resync") },
                    fn() {
                      (core.call)("password.sync", obj([("workspace", str(@signals.untracked(ws)))]), fn(res) {
                        match res {
                          Err(e) => (core.say)(error_text(e))
                          Ok(_) => ()
                        }
                      })
                    },
                    tone=Ghost,
                    busy=fn() { is_doing(core, ["password.sync"], [("workspace", ws())]) },
                    card_words=true,
                  )
                  |> ignore
                "approve" =>
                  @sf.button_node(
                    p,
                    fn() { tr("web-pages.plugins.bitwarden.ask.approve") },
                    approve,
                    tone=Primary,
                    busy=fn() { pw_card_pending.get(request()) == Some(true) },
                    disabled=under,
                    card_words=true,
                  )
                  |> ignore
                _ =>
                  @sf.words_node(p, fn() { tr("web-pages.plugins.bitwarden.ask.elsewhereHint") }, fn() { @sf.ask_note })
                  |> ignore
              }
            })
            foot_row.show(fn() { command() != "" }, fn(s) {
              @sf.action_box_node(
                s,
                fn() { tr("web-pages.plugins.bitwarden.ask.details") },
                fn(_) { show_cmd.set(!show_cmd.untracked()) },
                fn(b) {
                  @sf.style_node(
                    b,
                    fn() {
                      if @sf.lit_node(b) || show_cmd.get() {
                        @ui.css("row justify=JCenter align=ACenter radius=Full bg=A(Fg,O8)")
                      } else {
                        @ui.css("row justify=JCenter align=ACenter radius=Full")
                      }
                    },
                    in_row=true,
                  )
                  b.width(Is(Some(32.0))).height(Is(Some(32.0))) |> ignore
                  @sf.icon_node(b, "info", 16.0, By(fn() { @sf.theme().p.muted })) |> ignore
                },
              )
              |> ignore
            })
          })
          |> ignore
        })
      },
    )
  })
}

///|
pub fn password_outcome_node(
  v : @view.View,
  status : () -> String,
  matched_name : () -> String,
  inline : () -> Bool,
) -> Unit {
  ask_outcome_node(
    v,
    fn() { status() == "granted" },
    fn() {
      let base : String = match status() {
        "granted" => tr("web-pages.plugins.bitwarden.ask.granted")
        "denied" => tr("web-pages.plugins.bitwarden.ask.denied")
        _ => tr("web-pages.plugins.bitwarden.ask.expired")
      }
      let m = matched_name()
      [@ui.span(if m != "" { base + " (" + m + ")" } else { base })]
    },
    inline,
  )
}
