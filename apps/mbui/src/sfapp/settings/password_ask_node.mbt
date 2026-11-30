// Liquid Glass approval card for an agent's `password_use` request (`$.passwordAsk`), matching the finalized
// single-layer iOS 27 Liquid Glass Credential Pass design from `vault_ask_node.mbt`:
// - Two-tier hero (where it comes from: `从 Bitwarden 取用` / `从 1Password 取用` / `手动填入`, + bold item name) and
//   a top-right concentric `×`
// - Hairline-separated key-value receipt rows (`发往` / `方式`)
// - Full-bleed hairline divider + its buttons + bottom-right concentric `i` command toggle
//
// One request, three sources the core seals alike (`password.approve`'s `provider`, client/core-ts/src/passwords/
// provider.ts): the Bitwarden plugin where it is set up on this device (the core says how it stands: `answer`),
// 1Password through its `op` tool where the host runs it (macOS, Windows: password_op.mbt), and the secret typed in on
// the card once (never kept). A person who never set up Bitwarden is offered the other two, never sent to a plugin
// they do not use.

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
// kept across runs: immutable style value
let pw_typed : @ui.Style = @ui.css("w=Full gap=S2")

///|
// kept across runs: immutable style value
let pw_choice_base : @ui.Style = @ui.css("row w=Full radius=Full gap=S2 align=ACenter justify=JBetween")

///|
/// One of 1Password's items to pick: a full-width capsule on the faint ground, its words on one line, a chevron at its
/// end (as a sign-in card's logins are).
fn pw_choice_box() -> @ui.Style {
  let h = @sf.button_height()
  let padx = @sf.card_pad - @sf.card_foot_in(h)
  pw_choice_base.then(@ui.style(h=Fixed(h), pl=@sf.room_of(padx), pr=@sf.room_of(padx)))
}

///|
fn pw_choice_words() -> @ui.TextStyle {
  @ui.text_style(size=Ui, leading=L5, weight=if @sf.theme().touch { Semibold } else { Medium }, color=Fg, wrap=false, w=Cut)
}

///|
/// Whether the core says Bitwarden is set up on this device for the request (approved with it, or a step of it first).
fn pw_bitwarden_answer(answer : String) -> Bool {
  match answer {
    "approve" | "disconnected" | "locked" | "notFound" | "folderMissing" | "outsideFolder" => true
    _ => false
  }
}

///|
/// What a decided request's line says it was given from.
fn pw_granted_words(provider : String) -> String {
  match provider {
    "1password" => tr("web-pages.passwords.ask.grantedOnePassword")
    "typed" => tr("web-pages.passwords.ask.grantedTyped")
    _ => tr("web-pages.plugins.bitwarden.ask.granted")
  }
}

///|
fn pw_ended_words(status : String, provider : String) -> String {
  match status {
    "granted" => pw_granted_words(provider)
    "denied" => tr("web-pages.plugins.bitwarden.ask.denied")
    _ => tr("web-pages.plugins.bitwarden.ask.expired")
  }
}

///|
/// Why 1Password did not give an item, in the person's words.
fn pw_op_trouble(t : @hostapi.OpTrouble) -> String {
  match t {
    NoTool => tr("web-pages.passwords.ask.noOp")
    Unreached => tr("web-pages.passwords.ask.unreached")
    Other(why) => fill("web-pages.passwords.ask.failed", [("why", why)])
  }
}

///|
/// Liquid Glass approval card for a `password_use` request in a chat.
pub fn password_card_node(
  v : @view.View,
  core : Core,
  ws : () -> String,
  request : () -> String,
  query : () -> String,
  uri : () -> String,
  kind : () -> String,
  mode : () -> String,
  reason : () -> String,
  how_text : () -> String,
  command : () -> String,
  answer : () -> String,
  matched_id : () -> String,
  matched_name : () -> String,
  provider : () -> String,
  ended : () -> (String, String)?,
) -> Unit {
  let pw_card_pending : @sf.LiveMap[String, Bool] = @sf.LiveMap::new()
  // (where this device takes it from, by request: "op" 1Password, "typed" typed in here; absent: as the core says)
  let pw_source : @sf.LiveMap[String, String] = @sf.LiveMap::new()
  // (1Password asked, by request: listing / getting (a run under way), choosing, said (why it gave nothing))
  let op_step : @sf.LiveMap[String, String] = @sf.LiveMap::new()
  let op_note : @sf.LiveMap[String, String] = @sf.LiveMap::new()
  let op_choices : @sf.LiveMap[String, Array[OpItem]] = @sf.LiveMap::new()
  let op_runs : @sf.LiveMap[String, @hostapi.OpRun] = @sf.LiveMap::new()
  let op_picked : Map[String, OpItem] = Map([])
  let fields : Map[String, @ui.Field] = Map([])
  let show_cmd : @signals.Signal[Bool] = @signals.signal(false)
  let op_able = @hostapi.passwords()
  // (what the request wants, as the core reads it: an SSH key where it is to be handed to ssh)
  let want_kind = fn() {
    let k = kind()
    if k == "" && mode() == "ssh" {
      "ssh_key"
    } else {
      k
    }
  }
  let field_of = fn(part : String) {
    let key = @signals.untracked(request) + part
    match fields.get(key) {
      Some(f) => f
      None => {
        let f = @ui.Field::new()
        fields[key] = f
        f
      }
    }
  }
  let source = fn() { pw_source.get(request()).unwrap_or("") }
  let step = fn() { op_step.get(request()).unwrap_or("") }
  let can_deny = fn() {
    ended() is None && answer() != "elsewhere" && answer() != "decided"
  }
  let under = fn() {
    let r = request()
    pw_card_pending.get(r) is Some(_) || is_doing(core, ["password.approve", "password.deny", "password.sync"], [("workspace", ws())])
  }
  let op_stop = fn(r : String) {
    match op_runs.get(r) {
      Some(run) => run.end()
      None => ()
    }
    op_runs.remove(r)
  }
  let back = fn() {
    let r = @signals.untracked(request)
    op_stop(r)
    op_step.remove(r)
    op_note.remove(r)
    op_choices.remove(r)
    pw_source.remove(r)
  }
  let deny = fn() {
    let r = @signals.untracked(request)
    op_stop(r)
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
  // (approved with what this device gives: `given` the secret's parts, as the core's buildSuppliedSecret takes them)
  let send = fn(provider_id : String, given : Array[(String, Json)], name : String) {
    let r = @signals.untracked(request)
    pw_card_pending[r] = true
    let params : Array[(String, Json)] = [("workspace", str(@signals.untracked(ws))), ("request", str(r)), ("provider", str(provider_id))]
    if name != "" {
      params.push(("matchedName", str(name)))
    }
    for g in given {
      params.push(g)
    }
    (core.call)("password.approve", obj(params), fn(res) {
      pw_card_pending.remove(r)
      match res {
        Err(e) =>
          if op_step.get(r) == Some("sending") {
            op_note[r] = error_text(e)
            op_step[r] = "said"
          } else {
            (core.say)(fill("android-misc.act.failed", [("what", tr("web-pages.plugins.bitwarden.ask.approve")), ("error", error_text(e))]))
          }
        Ok(_) => {
          op_picked.remove(r)
          fields.remove(r + "/secret")
          fields.remove(r + "/username")
        }
      }
    })
  }
  let approve = fn() {
    let item_id = @signals.untracked(matched_id)
    send("bitwarden", if item_id != "" { [("itemId", str(item_id))] } else { [] }, "")
  }
  let typed_ready = fn() { field_of("/secret").text().trim(chars=" \n\t").to_owned() != "" }
  let approve_typed = fn() {
    let k = @signals.untracked(want_kind)
    let secret = field_of("/secret").text()
    let given : Array[(String, Json)] = if k == "ssh_key" {
      [("privateKey", str(secret))]
    } else if k == "login" {
      let user = field_of("/username").text().trim(chars=" ").to_owned()
      if user != "" {
        [("password", str(secret)), ("username", str(user))]
      } else {
        [("password", str(secret))]
      }
    } else {
      [("value", str(secret))]
    }
    send("typed", given, "")
  }
  let op_said = fn(r : String, note : String) {
    op_stop(r)
    op_note[r] = note
    op_step[r] = "said"
  }
  let op_ask = fn(r : String, args : Array[String], next : String) {
    op_stop(r)
    match @hostapi.op_run(args) {
      Some(run) => {
        op_runs[r] = run
        op_step[r] = next
      }
      None => op_said(r, tr("web-pages.passwords.ask.noOp"))
    }
  }
  let op_pick = fn(item : OpItem) {
    let r = @signals.untracked(request)
    op_choices.remove(r)
    op_picked[r] = item
    op_ask(r, op_get_args(item), "getting")
  }
  let op_start = fn() {
    let r = @signals.untracked(request)
    pw_source[r] = "op"
    op_note.remove(r)
    op_ask(r, op_list_args(), "listing")
  }
  let typed_start = fn() {
    let r = @signals.untracked(request)
    op_stop(r)
    op_step.remove(r)
    op_note.remove(r)
    op_choices.remove(r)
    pw_source[r] = "typed"
    field_of("/secret").focus()
  }
  // (a run of op under way ended, as the host's word says: what it said taken, once)
  v.reacts(
    fn() { op_runs.get(request()).bind(fn(run) { run.done() }) is Some(_) },
    fn(ended) {
      if ended {
        @signals.untracked(fn() {
          let r = request()
          guard op_runs.get(r) is Some(run) else { return }
          guard run.done() is Some(d) else { return }
          op_stop(r)
          match d.trouble() {
            Some(t) => {
              op_said(r, pw_op_trouble(t))
              return
            }
            None => ()
          }
          match op_step.get(r).unwrap_or("") {
            "listing" => {
              let found = op_items_for(d.out, query(), uri())
              if found.is_empty() {
                let name = if query() != "" { query() } else { op_host_of(uri()) }
                op_said(r, fill("web-pages.passwords.ask.none", [("name", name)]))
              } else if found.length() == 1 {
                op_pick(found[0])
              } else {
                op_choices[r] = found
                op_step[r] = "choosing"
              }
            }
            "getting" => {
              let item = op_picked.get(r)
              match op_approve_params(op_secret_of(d.out), want_kind()) {
                Some(given) => {
                  op_step[r] = "sending"
                  send("1password", given, item.map(fn(i) { i.title }).unwrap_or(""))
                }
                None => op_said(r, tr("web-pages.passwords.ask.empty"))
              }
            }
            _ => ()
          }
        })
      }
    },
  )
  // (where it comes from, as the card's kicker says it)
  let kicker = fn() {
    match source() {
      "typed" => tr("web-pages.passwords.ask.typedTitle")
      "op" => tr("web-pages.passwords.ask.fromOnePassword")
      _ =>
        if pw_bitwarden_answer(answer()) {
          tr("web-pages.plugins.bitwarden.ask.fromBitwarden")
        } else if answer() == "disabled" && op_able {
          tr("web-pages.passwords.ask.fromOnePassword")
        } else {
          tr("web-pages.passwords.ask.fromYou")
        }
    }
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
          @sf.words_node(title_col, kicker, fn() { @sf.ask_note }) |> ignore
          @sf.words_node(
            title_col,
            fn() {
              let m = matched_name()
              if m != "" {
                m
              } else if query() != "" {
                query()
              } else {
                op_host_of(uri())
              }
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
      w.show(fn() { ended() is None && source() == "" && (answer() == "folderMissing" || answer() == "outsideFolder") }, fn(s) {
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
      // 6. 1Password: why it gave nothing, or its items to pick from
      w.show(fn() { ended() is None && source() == "op" && step() == "said" }, fn(s) {
        s.margin(Is((0.0, 6.0, 0.0, 0.0))) |> ignore
        @sf.words_node(s, fn() { op_note.get(request()).unwrap_or("") }, fn() { @sf.ask_note }) |> ignore
      })
      w.show(fn() { ended() is None && source() == "op" && step() == "choosing" }, fn(s) {
        @sf.style_node(s, fn() { pw_typed })
        s.margin(Is((0.0, 6.0, 0.0, 0.0))) |> ignore
        @sf.words_node(s, fn() { tr("web-pages.passwords.ask.pick") }, fn() { @sf.ask_note }) |> ignore
        s.each(fn() { op_choices.get(request()).unwrap_or([]) }, fn(i : OpItem) { i.id }, fn(r, item) {
          let words = fn() {
            let i = item.get()
            if i.username == "" { i.title } else { i.title + " · " + i.username }
          }
          @sf.action_box_node(r, words, fn(_) { op_pick(item.untracked()) }, fn(row) {
            @sf.style_node(row, pw_choice_box)
            row.ground(By(fn() { @ui.tree_theme().color(Faint) })) |> ignore
            @sf.hover_ground_node(row, lit=Some(fn() { row.focus_shown() || row.pointed() || row.press_shown() }))
            @sf.words_node(row, words, pw_choice_words) |> ignore
            @sf.icon_node(row, "chevron-right", 16.0, By(fn() { @ui.tree_theme().color(Muted) })).shrink(Is(0.0)) |> ignore
          })
          |> ignore
        })
      })
      // 7. Typed in here once: the secret (an account too for a login), never kept
      w.show(fn() { ended() is None && source() == "typed" }, fn(s) {
        @sf.style_node(s, fn() { pw_typed })
        s.margin(Is((0.0, 6.0, 0.0, 0.0))) |> ignore
        s.show(fn() { want_kind() == "login" }, fn(u) {
          @sf.input_node(
            u,
            field_of("/username"),
            placeholder=tr("web-pages.passwords.ask.usernamePlaceholder"),
            disabled=under,
            card_words=true,
          )
          |> ignore
        })
        s.pick(fn() { want_kind() == "ssh_key" }, fn(b, key) {
          if key {
            @sf.textarea_node(b, field_of("/secret"), rows=4, placeholder=tr("web-pages.passwords.ask.keyPlaceholder"), disabled=under, card_words=true)
            |> ignore
          } else {
            @sf.input_node(
              b,
              field_of("/secret"),
              placeholder=tr("web-pages.passwords.ask.secretPlaceholder"),
              secret=true,
              disabled=under,
              card_words=true,
              submitted=fn(_) { if @signals.untracked(typed_ready) && !@signals.untracked(under) { approve_typed() } },
            )
            |> ignore
          }
        })
      })
    })
    |> ignore
    answered_in_place_node(
      k,
      fn() {
        ended().map(fn(e) {
          let label = pw_ended_words(e.0, provider())
          (e.0 == "granted", [@ui.span(if e.1 != "" { label + " (" + e.1 + ")" } else { label })])
        })
      },
      fn(a) {
        vault_pass_tray_node(a, fn(tray) {
          tray.box(fn(foot_row) {
            @sf.style_node(foot_row, fn() { @sf.ask_foot.then(@ui.css("w=Full justify=JBetween align=ACenter")) }, in_row=true)
            // (what the foot offers now: typed in here, 1Password's step, else as the core says)
            let foot = fn() {
              match source() {
                "typed" => "typed"
                "op" => "op:" + step()
                _ => answer()
              }
            }
            foot_row.pick(foot, fn(p, at) {
              @sf.style_node(p, fn() { @sf.ask_foot }, in_row=true)
              let type_in = fn(tone : @sf.Tone) {
                @sf.button_node(p, fn() { tr("web-pages.passwords.ask.typeIn") }, typed_start, tone~, disabled=under, card_words=true)
                |> ignore
              }
              let plugin = fn(words : String, tone : @sf.Tone) {
                @sf.button_node(p, fn() { tr(words) }, fn() { (core.push)(Plugin("bitwarden")) }, tone~, card_words=true)
                |> ignore
              }
              match at {
                "typed" => {
                  @sf.button_node(
                    p,
                    fn() { tr("web-pages.passwords.ask.use") },
                    approve_typed,
                    tone=Primary,
                    busy=fn() { pw_card_pending.get(request()) == Some(true) },
                    disabled=fn() { under() || !typed_ready() },
                    card_words=true,
                  )
                  |> ignore
                  @sf.button_node(p, fn() { tr("web-pages.passwords.ask.back") }, back, tone=Ghost, disabled=under, card_words=true)
                  |> ignore
                }
                "op:listing" | "op:getting" | "op:sending" =>
                  @sf.button_node(
                    p,
                    fn() { tr("web-pages.passwords.ask.asking") },
                    fn() {  },
                    tone=Primary,
                    busy=fn() { true },
                    disabled=fn() { true },
                    card_words=true,
                  )
                  |> ignore
                "op:choosing" =>
                  @sf.button_node(p, fn() { tr("web-pages.passwords.ask.back") }, back, tone=Ghost, card_words=true) |> ignore
                "op:said" | "op:" => {
                  @sf.button_node(p, fn() { tr("web-pages.passwords.ask.retry") }, op_start, tone=Primary, card_words=true)
                  |> ignore
                  type_in(Ghost)
                }
                "disabled" =>
                  if op_able {
                    @sf.button_node(p, fn() { tr("web-pages.passwords.ask.useOnePassword") }, op_start, tone=Primary, card_words=true)
                    |> ignore
                    type_in(Ghost)
                  } else {
                    type_in(Primary)
                  }
                "disconnected" => {
                  plugin("web-pages.plugins.bitwarden.ask.connect", Primary)
                  type_in(Ghost)
                }
                "locked" => {
                  plugin("web-pages.plugins.bitwarden.ask.unlock", Primary)
                  type_in(Ghost)
                }
                "folderMissing" | "outsideFolder" => {
                  plugin("web-pages.plugins.bitwarden.ask.openSettings", Ghost)
                  type_in(Ghost)
                }
                "notFound" => {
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
                  type_in(Ghost)
                }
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
  provider : () -> String,
  inline : () -> Bool,
) -> Unit {
  ask_outcome_node(
    v,
    fn() { status() == "granted" },
    fn() {
      let base = pw_ended_words(status(), provider())
      let m = matched_name()
      [@ui.span(if m != "" { base + " (" + m + ")" } else { base })]
    },
    inline,
  )
}
