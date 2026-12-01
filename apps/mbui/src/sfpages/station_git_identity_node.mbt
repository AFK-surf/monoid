// Station Settings → "Git 提交身份" section (`station_git_identity_node`):
// displays and manages per-member Git commit `user.name` and `user.email` bindings on a station
// via `gitIdentity.list`, `gitIdentity.set`, and `gitIdentity.delete`, using native compound rows
// (`@sf.row_box_node`) and an edit/add dialog (`open_dialog_nodes`).

///|
// kept across runs: cached `GET /git-identities` payload per station; `git_identity_reset` empties it
let git_identity_cache : Map[String, Json] = Map([])

///|
fn git_identity_reset() -> Unit {
  git_identity_cache.clear()
}

///|
// kept across runs: a value (no field of it changes)
let st_git_err_row : @ui.Style = @ui.css("w=Full row align=AStart gap=S2_5 py=S2")

///|
#derive(Eq)
priv struct GitIdentityRow {
  email : String
  git_name : String
  git_email : String
  is_me : Bool
  configured : Bool
}

///|
fn git_identity_is_ws(c : Char) -> Bool {
  let code = c.to_int()
  c == ' ' ||
  c == '\t' ||
  c == '\n' ||
  c == '\r' ||
  code == 0x000B ||
  code == 0x000C ||
  code == 0x00A0 ||
  code == 0x1680 ||
  (code >= 0x2000 && code <= 0x200A) ||
  code == 0x2028 ||
  code == 0x2029 ||
  code == 0x202F ||
  code == 0x205F ||
  code == 0x3000 ||
  code == 0xFEFF
}

///|
fn git_identity_trim(raw : String) -> String {
  let chars : Array[Char] = []
  for c in raw {
    chars.push(c)
  }
  let mut start = 0
  let mut end = chars.length()
  while start < end && git_identity_is_ws(chars[start]) {
    start += 1
  }
  while end > start && git_identity_is_ws(chars[end - 1]) {
    end -= 1
  }
  if start == 0 && end == chars.length() {
    return raw
  }
  let buf = StringBuilder()
  for i in start..<end {
    buf.write_char(chars[i])
  }
  buf.to_string()
}

///|
fn git_identity_valid_email(raw : String) -> Bool {
  let s = git_identity_trim(raw)
  if s == "" || s.length() > 256 {
    return false
  }
  for c in s {
    if git_identity_is_ws(c) || c == '\u{0}' {
      return false
    }
  }
  match s.find("@") {
    Some(at) if at > 0 && at < s.length() - 1 => {
      let rest = s[at + 1:].to_owned()
      if rest.contains("@") {
        return false
      }
      match rest.find(".") {
        Some(dot) => dot > 0 && dot < rest.length() - 1
        None => false
      }
    }
    _ => false
  }
}

///|
fn git_identity_single_line(raw : String) -> Bool {
  for c in raw {
    if c == '\n' || c == '\r' || c == '\u{0}' {
      return false
    }
  }
  raw.length() <= 256
}

///|
fn git_identity_is_unsupported(err : Json) -> Bool {
  let msg = @settings.error_text(err).to_lower()
  let code = text(Some(err), "code").to_lower()
  let status = count(Some(err), "status")
  status == 404 || code == "not_found" || code == "http_404" || msg.contains("404") || msg.contains("not found")
}

///|
fn git_identity_error_row_node(
  p : @view.View,
  err_msg : @signals.Signal[String],
  reload : () -> Unit,
) -> Unit {
  p.box(fn(er) {
    @sf.style_node(er, fn() { st_git_err_row })
    er.box(fn(tx) {
      tx.grow(Is(1.0)) |> ignore
      @sf.words_node(tx, fn() { err_msg.get() }, fn() { st_mcp_err }) |> ignore
    })
    |> ignore
    @sf.button_node(er, fn() { @sf.t("web-pages.stations.gitIdentityRetry") }, reload, tone=Ghost) |> ignore
  })
  |> ignore
}

///|
fn git_identity_rows(data : Json?, viewer_email : String, can_self_edit : Bool) -> Array[GitIdentityRow] {
  let members = items(data, "members")
  let me_obj = field(data, "me")
  let me_email_raw = match text(me_obj, "email") {
    "" => viewer_email
    e => e
  }
  let me_email = git_identity_trim(me_email_raw).to_lower()
  let by_email : Map[String, (String, String)] = Map([])
  for m in members {
    let em = git_identity_trim(text(Some(m), "email")).to_lower()
    if em == "" {
      continue
    }
    let gn = git_identity_trim(text(Some(m), "gitName"))
    let ge = git_identity_trim(text(Some(m), "gitEmail"))
    if gn != "" || ge != "" {
      by_email[em] = (gn, ge)
    }
  }
  let out : Array[GitIdentityRow] = []
  if me_email != "" {
    let (gn, ge) = match by_email.get(me_email) {
      Some(pair) => pair
      None => (git_identity_trim(text(me_obj, "gitName")), git_identity_trim(text(me_obj, "gitEmail")))
    }
    let configured = gn != "" || ge != ""
    if configured || can_self_edit {
      out.push({ email: me_email, git_name: gn, git_email: ge, is_me: true, configured })
    }
  }
  let others : Array[String] = []
  by_email.each(fn(em, _) {
    if em != me_email {
      others.push(em)
    }
  })
  others.sort()
  for em in others {
    match by_email.get(em) {
      Some((gn, ge)) => out.push({ email: em, git_name: gn, git_email: ge, is_me: false, configured: true })
      None => ()
    }
  }
  out
}

///|
fn git_identity_row_title(row : GitIdentityRow) -> String {
  if !row.configured {
    return row.email
  }
  if row.git_name != "" {
    row.git_name
  } else if row.git_email != "" {
    row.git_email
  } else {
    row.email
  }
}

///|
fn git_identity_row_note(row : GitIdentityRow) -> String {
  if !row.configured {
    return @sf.t("web-pages.stations.gitIdentityUnset")
  }
  if row.git_name != "" && row.git_email != "" {
    if row.git_email.to_lower() == row.email {
      row.git_email
    } else {
      row.git_email + " · " + row.email
    }
  } else if row.git_name != "" {
    row.email
  } else if row.git_email.to_lower() == row.email {
    ""
  } else {
    row.email
  }
}

///|
/// Station Settings → "Git 提交身份" section: shows per-member Git commit `user.name`/`user.email`
/// bindings on `address`, letting regular members edit/clear their own identity and workspace
/// owners/admins manage all members. Silently hides on older stations that return 404.
fn station_git_identity_node(
  b : @view.View,
  core : Core,
  here : () -> Here,
  address : String,
  manager : Bool,
  online : () -> Bool,
) -> Unit {
  let initial = git_identity_cache.get(address)
  let data : @signals.Signal[Json?] = @signals.signal(initial)
  let err_msg : @signals.Signal[String] = @signals.signal("")
  let unsupported : @signals.Signal[Bool] = @signals.signal(false)
  let alive = Ref(true)
  b.owns(fn() { alive.val = false }) |> ignore

  let reload = fn() {
    if !@signals.untracked(online) {
      return
    }
    err_msg.set("")
    (core.call)("gitIdentity.list", obj([("station", str(address))]), fn(r) {
      if !alive.val {
        return
      }
      match r {
        Ok(v) => {
          unsupported.set(false)
          err_msg.set("")
          git_identity_cache[address] = v
          data.set(Some(v))
        }
        Err(e) =>
          if git_identity_is_unsupported(e) {
            unsupported.set(true)
          } else {
            err_msg.set(@settings.error_text(e))
          }
      }
    })
  }

  b.reacts(online, fn(up) {
    if up {
      reload()
    }
  })

  let viewer_role = fn() { role_of(core, here()) }
  let is_viewer = fn() {
    let r = viewer_role()
    r == "viewer" || r == ""
  }
  let can_self_edit = fn() { online() && !is_viewer() }
  let viewer_email = fn() { here().email }
  let rows = fn() { git_identity_rows(data.get(), viewer_email(), can_self_edit()) }
  let configured_count = fn() { items(data.get(), "members").length() }
  let me_row = fn() { rows().iter().find_first(fn(r) { r.is_me }) }

  let confirm_clear = fn(email : String) {
    @sf.confirm(
      @sf.t("web-pages.stations.gitIdentityClearTitle"),
      @sf.t("web-pages.stations.gitIdentityClearBody"),
      @sf.t("web-pages.stations.gitIdentityClear"),
      fn() {
        @settings.act(
          core,
          @sf.t("web-pages.stations.gitIdentityClear"),
          "gitIdentity.delete",
          obj([("station", str(address)), ("email", str(email))]),
          done=@sf.t("web-pages.stations.gitIdentityCleared"),
          then=fn(_) { reload() },
        )
      },
      danger=true,
      facts=[(@sf.t("common.confirmFact.member"), email)],
    )
  }

  b.show(fn() { !unsupported.get() }, fn(sec_wrap) {
    st_section_node(
      sec_wrap,
      fn() { @sf.t("web-pages.stations.gitIdentity") },
      count=configured_count,
      note=fn() { @sf.t("web-pages.stations.gitIdentityLead") },
      ends=(
        fn() {
          let needs_self = match me_row() {
            Some(m) => !m.configured
            None => false
          }
          online() && data.get() is Some(_) && (manager || (!is_viewer() && needs_self))
        },
        fn(e) {
          if manager {
            @sf.button_node(
              e,
              fn() { @sf.t("web-pages.stations.gitIdentityAdd") },
              fn() { open_git_identity_dialog(core, address, "", "", "", false, reload) },
              icon="plus",
              tone=Ghost,
            )
            |> ignore
          } else {
            @sf.button_node(
              e,
              fn() { @sf.t("web-pages.stations.gitIdentitySetMine") },
              fn() {
                match @signals.untracked(me_row) {
                  Some(m) => open_git_identity_dialog(core, address, m.email, m.git_name, m.git_email, m.configured, reload)
                  None => ()
                }
              },
              icon="edit",
              tone=Ghost,
            )
            |> ignore
          }
        },
      ),
      fn(sec) {
        let state_kind = fn() {
          if data.get() is Some(_) {
            2
          } else if err_msg.get() != "" {
            1
          } else {
            0
          }
        }
        sec.pick(state_kind, fn(p, kind) {
          if kind == 0 {
            @sf.section_none_node(p, fn() { @sf.t("web-pages.stations.gitIdentityLoading") })
          } else if kind == 1 {
            git_identity_error_row_node(p, err_msg, reload)
          } else {
            p.show(fn() { err_msg.get() != "" }, fn(ep) {
              git_identity_error_row_node(ep, err_msg, reload)
            })
            p.pick(fn() { rows().length() == 0 }, fn(lp, empty) {
              if empty {
                @sf.section_none_node(lp, fn() { @sf.t("web-pages.stations.gitIdentityEmpty") })
              } else {
                @sf.group_node(lp, fn(g) {
                  g.each(rows, fn(r) { r.email }, fn(row_v, r_sig) {
                    let can_edit = fn() {
                      let r = r_sig.get()
                      online() && !is_viewer() && (manager || r.is_me)
                    }
                    let open_edit = fn() {
                      let r = @signals.untracked(fn() { r_sig.get() })
                      open_git_identity_dialog(core, address, r.email, r.git_name, r.git_email, r.configured, reload)
                    }
                    row_v.on_menu(fn(m) {
                      if !@signals.untracked(can_edit) {
                        return
                      }
                      let r = @signals.untracked(fn() { r_sig.get() })
                      let menu_items : Array[@sf.MenuItem?] = [
                        Some(@sf.menu_item_of(@sf.t("common.edit"), icon="edit", open_edit)),
                      ]
                      if r.configured {
                        menu_items.push(
                          Some(@sf.menu_item_of(@sf.t("web-pages.stations.gitIdentityClear"), icon="trash", danger=true, fn() { confirm_clear(r.email) })),
                        )
                      }
                      @sf.menu(menu_items, from=@sf.at_point(m.wx, m.wy))
                    })
                    |> ignore
                    row_v.pick(can_edit, fn(rp, editable) {
                      let body = fn(rs : @sf.RowScope) {
                        rs.lead(icon_line=true, fn(l) {
                          @sf.icon_node(
                            l,
                            "user",
                            18.0,
                            By(fn() {
                              if r_sig.get().configured {
                                @ui.tree_theme().color(Positive)
                              } else {
                                @sf.theme().p.muted
                              }
                            }),
                          )
                          |> ignore
                        })
                        rs.title(
                          tone=RowStrong,
                          cut=true,
                          after=fn(a) {
                            a.show(fn() { r_sig.get().is_me }, fn(me_b) {
                              @sf.badge_node(me_b, fn() { @sf.t("web-pages.stations.gitIdentityMe") }, tone=Blue) |> ignore
                            })
                          },
                        )
                        rs.note(fn() { git_identity_row_note(r_sig.get()) }, cut=true)
                        rs.tail(fn(t) {
                          t.box(fn(st) {
                            @sf.style_node(st, fn() { st_mcp_status_wrap })
                            @sf.state_dot_node(st, fn() { if r_sig.get().configured { "live" } else { "off" } })
                            @sf.words_node(
                              st,
                              fn() {
                                if r_sig.get().configured {
                                  @sf.t("web-pages.stations.gitIdentityActive")
                                } else {
                                  @sf.t("web-pages.stations.gitIdentityDefault")
                                }
                              },
                              fn() { st_mcp_status },
                            )
                            |> ignore
                          })
                          |> ignore
                        })
                        if editable {
                          rs.chevron()
                        }
                      }
                      if editable {
                        @sf.row_box_node(rp, fn() { git_identity_row_title(r_sig.get()) }, press=open_edit, body)
                      } else {
                        @sf.row_box_node(rp, fn() { git_identity_row_title(r_sig.get()) }, body)
                      }
                    })
                  })
                })
              }
            })
          }
        })
      },
    )
  })
}

///|
fn open_git_identity_dialog(
  core : Core,
  address : String,
  existing_email : String,
  init_name : String,
  init_email : String,
  is_configured : Bool,
  on_saved : () -> Unit,
) -> Unit {
  let email_locked = existing_email != ""
  let f_member = @ui.Field::new(text=existing_email)
  let f_name = @ui.Field::new(text=init_name)
  let f_email = @ui.Field::new(text=init_email)
  let err_msg : @signals.Signal[String] = @signals.signal("")
  let saving : @signals.Signal[Bool] = @signals.signal(false)

  let title = if email_locked {
    @sf.t("web-pages.stations.gitIdentityEdit")
  } else {
    @sf.t("web-pages.stations.gitIdentityAddTitle")
  }

  open_dialog_nodes(
    title,
    fn(v, _) {
      @sf.field_node(v, fn() { @sf.t("web-pages.stations.gitIdentityMember") }, fn(f) {
        @sf.input_node(
          f,
          f_member,
          placeholder=@sf.t("web-pages.stations.gitIdentityMemberPh"),
          label=@sf.t("web-pages.stations.gitIdentityMember"),
          disabled=fn() { email_locked },
        )
        |> ignore
      })
      @sf.field_node(v, fn() { @sf.t("web-pages.stations.gitIdentityName") }, fn(f) {
        @sf.input_node(
          f,
          f_name,
          placeholder=@sf.t("web-pages.stations.gitIdentityNamePh"),
          label=@sf.t("web-pages.stations.gitIdentityName"),
        )
        |> ignore
      })
      @sf.field_node(
        v,
        fn() { @sf.t("web-pages.stations.gitIdentityEmail") },
        hint=fn() { @sf.t("web-pages.stations.gitIdentityEmailHint") },
        fn(f) {
          @sf.input_node(
            f,
            f_email,
            placeholder=@sf.t("web-pages.stations.gitIdentityEmailPh"),
            label=@sf.t("web-pages.stations.gitIdentityEmail"),
          )
          |> ignore
        },
      )
      v.show(fn() { err_msg.get() != "" }, fn(e) {
        @sf.words_node(e, fn() { err_msg.get() }, fn() { st_mcp_err }) |> ignore
      })
    },
    fn(v, shut) {
      if is_configured && email_locked {
        @sf.button_node(
          v,
          fn() { @sf.t("web-pages.stations.gitIdentityClear") },
          fn() {
            @sf.confirm(
              @sf.t("web-pages.stations.gitIdentityClearTitle"),
              @sf.t("web-pages.stations.gitIdentityClearBody"),
              @sf.t("web-pages.stations.gitIdentityClear"),
              fn() {
                @settings.act(
                  core,
                  @sf.t("web-pages.stations.gitIdentityClear"),
                  "gitIdentity.delete",
                  obj([("station", str(address)), ("email", str(existing_email))]),
                  done=@sf.t("web-pages.stations.gitIdentityCleared"),
                  then=fn(_) { on_saved() },
                )
                shut()
              },
              danger=true,
              facts=[(@sf.t("common.confirmFact.member"), existing_email)],
            )
          },
          tone=Danger,
          disabled=fn() { saving.get() },
        )
        |> ignore
        v.box(fn(sp) { @sf.style_node(sp, fn() { st_mcp_dialog_foot_spacer }) }) |> ignore
      }
      @sf.button_node(v, fn() { @sf.t("common.cancel") }, shut, tone=Ghost, disabled=fn() { saving.get() }) |> ignore
      @sf.button_node(
        v,
        fn() { @sf.t("common.save") },
        fn() {
          let member_email = git_identity_trim(f_member.text()).to_lower()
          let git_name = git_identity_trim(f_name.text())
          let git_email = git_identity_trim(f_email.text())
          if !git_identity_valid_email(member_email) {
            err_msg.set(@sf.t("web-pages.stations.gitIdentityMemberRequired"))
            return
          }
          if git_name == "" && git_email == "" {
            err_msg.set(@sf.t("web-pages.stations.gitIdentityValueRequired"))
            return
          }
          if !git_identity_single_line(git_name) {
            err_msg.set(@sf.t("web-pages.stations.gitIdentityNameInvalid"))
            return
          }
          if git_email != "" && !git_identity_valid_email(git_email) {
            err_msg.set(@sf.t("web-pages.stations.gitIdentityEmailInvalid"))
            return
          }
          err_msg.set("")
          saving.set(true)
          let params : Array[(String, Json)] = [
            ("station", str(address)),
            ("email", str(member_email)),
            ("gitName", if git_name == "" { Json::null() } else { str(git_name) }),
            ("gitEmail", if git_email == "" { Json::null() } else { str(git_email) }),
          ]
          (core.call)("gitIdentity.set", obj(params), fn(r) {
            saving.set(false)
            match r {
              Ok(_) => {
                (core.say)(@sf.t("web-pages.stations.gitIdentitySaved"))
                @ui.haptic(Confirm)
                shut()
                on_saved()
              }
              Err(e) => {
                @ui.haptic(Reject)
                err_msg.set(@settings.error_text(e))
              }
            }
          })
        },
        tone=Primary,
        busy=fn() { saving.get() },
        disabled=fn() { saving.get() },
      )
      |> ignore
    },
  )
}
