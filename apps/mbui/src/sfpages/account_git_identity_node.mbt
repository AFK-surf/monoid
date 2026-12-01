// Person Settings (账号 / `me_node`) → "Git 提交署名" item (`account_git_identity_node`):
// displays and manages the signed-in person's own Git commit `user.name` and `user.email`
// stored on-device and carried by the core across all stations of their workspaces
// (`gitIdentity.setMine`, `gitIdentity.clearMine`, `gitIdentity.retry`).
// Never shows or edits other members' identities.

///|
// kept across runs: a value (no field of it changes)
let st_me_git_block : @ui.Style = @ui.css("w=Full")

///|
// kept across runs: a value (no field of it changes)
let st_me_git_err_row : @ui.Style = @ui.css("w=Full row align=AStart gap=S2_5 py=S2")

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
fn account_git_identity_summary(git_name : String, git_email : String, outdated : Array[String]) -> String {
  let base = if git_name == "" && git_email == "" {
    @sf.t("web-pages.settings.account.gitIdentityUnset")
  } else if git_name != "" && git_email != "" {
    git_name + " <" + git_email + ">"
  } else if git_name != "" {
    git_name
  } else {
    git_email
  }
  if outdated.is_empty() {
    base
  } else {
    base + "\n" + @sf.t("web-pages.settings.account.gitIdentityOutdated", args=[("stations", join(outdated, "、"))])
  }
}

///|
/// Single "Git 提交署名" item on the person's own Settings page (`me_node`): shows their current
/// `user.name` / `user.email`, warns which older stations need updating (404), and surfaces any
/// sync/refresh error with a first-line-aligned Retry button.
fn account_git_identity_node(
  b : @view.View,
  core : Core,
  here : () -> Here,
  accounts : () -> Array[Json],
) -> Unit {
  let my_git = fn() -> Json? {
    let sub = here().sub
    for a in accounts() {
      if text(Some(a), "sub") == sub {
        return field(Some(a), "gitIdentity")
      }
    }
    None
  }
  let git_name = fn() { git_identity_trim(text(my_git(), "gitName")) }
  let git_email = fn() { git_identity_trim(text(my_git(), "gitEmail")) }
  let outdated = fn() -> Array[String] {
    let out : Array[String] = []
    for item in items(my_git(), "outdated") {
      match item {
        String(s) if s != "" => out.push(s)
        _ => ()
      }
    }
    out
  }
  let sync_error = fn() { text(my_git(), "error") }
  let open_edit = fn() {
    let sub = @signals.untracked(here).sub
    let gn = @signals.untracked(git_name)
    let ge = @signals.untracked(git_email)
    open_account_git_identity_dialog(core, sub, gn, ge, gn != "" || ge != "")
  }
  let retry = fn() {
    let sub = @signals.untracked(here).sub
    @settings.act(
      core,
      @sf.t("web-pages.settings.account.gitIdentityRetry"),
      "gitIdentity.retry",
      obj([("account", str(sub))]),
    )
  }

  b.box(fn(col) {
    @sf.style_node(col, fn() { st_me_git_block })
    @sf.group_node(col, fn(g) {
      @sf.link_row_node(
        g,
        fn() { @sf.t("web-pages.settings.account.gitIdentity") },
        open_edit,
        note=fn() { account_git_identity_summary(git_name(), git_email(), outdated()) },
        strong=true,
      )
    })
    col.show(fn() { sync_error() != "" }, fn(ep) {
      @sf.style_node(ep, fn() { st_me_git_err_row })
      ep.box(fn(tx) {
        tx.grow(Is(1.0)).shrink(Is(1.0)).basis(Is(Some(0.0))).min_width(Is(Some(0.0))) |> ignore
        @sf.words_node(tx, sync_error, fn() { st_mcp_err }) |> ignore
      })
      |> ignore
      @sf.button_node(ep, fn() { @sf.t("web-pages.settings.account.gitIdentityRetry") }, retry, tone=Ghost) |> ignore
    })
  })
  |> ignore
}

///|
fn open_account_git_identity_dialog(
  core : Core,
  account_sub : String,
  init_name : String,
  init_email : String,
  is_configured : Bool,
) -> Unit {
  let f_name = @ui.Field::new(text=init_name)
  let f_email = @ui.Field::new(text=init_email)
  let err_msg : @signals.Signal[String] = @signals.signal("")
  let saving : @signals.Signal[Bool] = @signals.signal(false)

  open_dialog_nodes(
    @sf.t("web-pages.settings.account.gitIdentityEdit"),
    fn(v, _) {
      @sf.field_node(v, fn() { @sf.t("web-pages.settings.account.gitIdentityName") }, fn(f) {
        @sf.input_node(
          f,
          f_name,
          placeholder=@sf.t("web-pages.settings.account.gitIdentityNamePh"),
          label=@sf.t("web-pages.settings.account.gitIdentityName"),
        )
        |> ignore
      })
      @sf.field_node(
        v,
        fn() { @sf.t("web-pages.settings.account.gitIdentityEmail") },
        hint=fn() { @sf.t("web-pages.settings.account.gitIdentityEmailHint") },
        fn(f) {
          @sf.input_node(
            f,
            f_email,
            placeholder=@sf.t("web-pages.settings.account.gitIdentityEmailPh"),
            label=@sf.t("web-pages.settings.account.gitIdentityEmail"),
          )
          |> ignore
        },
      )
      v.show(fn() { err_msg.get() != "" }, fn(e) {
        @sf.words_node(e, fn() { err_msg.get() }, fn() { st_mcp_err }) |> ignore
      })
    },
    fn(v, shut) {
      if is_configured {
        @sf.button_node(
          v,
          fn() { @sf.t("web-pages.settings.account.gitIdentityClear") },
          fn() {
            @sf.confirm(
              @sf.t("web-pages.settings.account.gitIdentityClearTitle"),
              @sf.t("web-pages.settings.account.gitIdentityClearBody"),
              @sf.t("web-pages.settings.account.gitIdentityClear"),
              fn() {
                @settings.act(
                  core,
                  @sf.t("web-pages.settings.account.gitIdentityClear"),
                  "gitIdentity.clearMine",
                  obj([("account", str(account_sub))]),
                  done=@sf.t("web-pages.settings.account.gitIdentityCleared"),
                )
                shut()
              },
              danger=true,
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
          let git_name = git_identity_trim(f_name.text())
          let git_email = git_identity_trim(f_email.text())
          if git_name == "" && git_email == "" {
            err_msg.set(@sf.t("web-pages.settings.account.gitIdentityValueRequired"))
            return
          }
          if !git_identity_single_line(git_name) {
            err_msg.set(@sf.t("web-pages.settings.account.gitIdentityNameInvalid"))
            return
          }
          if git_email != "" && !git_identity_valid_email(git_email) {
            err_msg.set(@sf.t("web-pages.settings.account.gitIdentityEmailInvalid"))
            return
          }
          err_msg.set("")
          saving.set(true)
          let params : Array[(String, Json)] = [
            ("account", str(account_sub)),
            ("gitName", if git_name == "" { Json::null() } else { str(git_name) }),
            ("gitEmail", if git_email == "" { Json::null() } else { str(git_email) }),
          ]
          (core.call)("gitIdentity.setMine", obj(params), fn(r) {
            saving.set(false)
            match r {
              Ok(_) => {
                (core.say)(@sf.t("web-pages.settings.account.gitIdentitySaved"))
                @ui.haptic(Confirm)
                shut()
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
