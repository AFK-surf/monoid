// Workspace Settings (`workspace_node`) → "我的 Git 提交署名" item (`workspace_git_identity_node`):
// displays and manages the signed-in person's own Git commit `user.name` and `user.email`
// scoped strictly to the current workspace (`gitIdentity.setMine`, `gitIdentity.clearMine`,
// `gitIdentity.retry`), carried to that workspace's stations only.
// Never shows or edits other members' identities.

///|
// kept across runs: a value (no field of it changes)
let st_ws_git_block : @ui.Style = @ui.css("w=Full")

///|
// kept across runs: a value (no field of it changes)
let st_ws_git_err_col : @ui.Style = @ui.css("w=Full align=AStart gap=S1_5 py=S2")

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
fn workspace_git_identity_summary(git_name : String, git_email : String, outdated : Array[String]) -> String {
  let base = if git_name == "" && git_email == "" {
    @sf.t("web-pages.workspace.gitIdentityUnset")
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
    base + "\n" + @sf.t("web-pages.workspace.gitIdentityOutdated", args=[("stations", join(outdated, "、"))])
  }
}

///|
/// Single "我的 Git 提交署名" item on the workspace's Settings page (`workspace_node`): shows the
/// signed-in person's own `user.name` / `user.email` for this workspace, warns which older stations
/// in this workspace need updating (404), and surfaces any sync/refresh error with a Retry button.
fn workspace_git_identity_node(
  b : @view.View,
  core : Core,
  ws : () -> String,
  ways : () -> Json?,
  editable? : () -> Bool = fn() { true },
) -> Unit {
  let my_git = fn() -> Json? { field(ways(), "gitIdentity") }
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
    guard @signals.untracked(editable) else { return }
    let ws_id = @signals.untracked(ws)
    guard ws_id != "" else { return }
    let gn = @signals.untracked(git_name)
    let ge = @signals.untracked(git_email)
    open_workspace_git_identity_dialog(core, ws_id, gn, ge, gn != "" || ge != "")
  }
  let clear = fn() {
    guard @signals.untracked(editable) else { return }
    let ws_id = @signals.untracked(ws)
    guard ws_id != "" else { return }
    @sf.confirm(
      @sf.t("web-pages.workspace.gitIdentityClearTitle"),
      @sf.t("web-pages.workspace.gitIdentityClearBody"),
      @sf.t("web-pages.workspace.gitIdentityClear"),
      fn() {
        @settings.act(
          core,
          @sf.t("web-pages.workspace.gitIdentityClear"),
          "gitIdentity.clearMine",
          obj([("workspace", str(ws_id))]),
          done=@sf.t("web-pages.workspace.gitIdentityCleared"),
        )
      },
      danger=true,
    )
  }
  let retry = fn() {
    let ws_id = @signals.untracked(ws)
    guard ws_id != "" else { return }
    @settings.act(
      core,
      @sf.t("web-pages.workspace.gitIdentityRetry"),
      "gitIdentity.retry",
      obj([("workspace", str(ws_id))]),
    )
  }

  b.box(fn(col) {
    @sf.style_node(col, fn() { st_ws_git_block })
    @sf.group_node(col, fn(g) {
      g.pick(editable, fn(p, can_edit) {
        // (one set: 编辑 or 清除 from a menu beside the row, focus going there and back as a menu's does
        // (link_row_opens_node); none yet: straight to the dialog)
        @sf.link_row_opens_node(
          p,
          fn() { @sf.t("web-pages.workspace.gitIdentity") },
          fn(at) {
            if @signals.untracked(fn() { git_name() == "" && git_email() == "" }) {
              open_edit()
            } else {
              @sf.menu(
                [
                  Some(@sf.menu_item_of(@sf.t("common.edit"), icon="edit", further=true, open_edit)),
                  Some(@sf.menu_item_of(@sf.t("web-pages.workspace.gitIdentityClear"), icon="trash", danger=true, clear)),
                ],
                from=Node(at),
                along=End,
              )
            }
          },
          note=fn() { workspace_git_identity_summary(git_name(), git_email(), outdated()) },
          chevron=can_edit,
          goes=can_edit,
        )
      })
    })
    col.show(fn() { sync_error() != "" }, fn(ep) {
      @sf.style_node(ep, fn() { st_ws_git_err_col })
      @sf.words_node(ep, sync_error, fn() { st_mcp_err }) |> ignore
      @sf.button_node(ep, fn() { @sf.t("web-pages.workspace.gitIdentityRetry") }, retry, tone=Ghost) |> ignore
    })
  })
  |> ignore
}

///|
fn open_workspace_git_identity_dialog(
  core : Core,
  workspace_id : String,
  init_name : String,
  init_email : String,
  is_configured : Bool,
) -> Unit {
  let f_name = @ui.Field::new(text=init_name)
  let f_email = @ui.Field::new(text=init_email)
  let err_msg : @signals.Signal[String] = @signals.signal("")
  let saving : @signals.Signal[Bool] = @signals.signal(false)

  open_dialog_nodes(
    @sf.t("web-pages.workspace.gitIdentityEdit"),
    fn(v, _) {
      @sf.field_node(v, fn() { @sf.t("web-pages.workspace.gitIdentityName") }, fn(f) {
        @sf.input_node(
          f,
          f_name,
          placeholder=@sf.t("web-pages.workspace.gitIdentityNamePh"),
          label=@sf.t("web-pages.workspace.gitIdentityName"),
        )
        |> ignore
      })
      @sf.field_node(
        v,
        fn() { @sf.t("web-pages.workspace.gitIdentityEmail") },
        hint=fn() { @sf.t("web-pages.workspace.gitIdentityEmailHint") },
        fn(f) {
          @sf.input_node(
            f,
            f_email,
            placeholder=@sf.t("web-pages.workspace.gitIdentityEmailPh"),
            label=@sf.t("web-pages.workspace.gitIdentityEmail"),
          )
          |> ignore
        },
      )
      v.show(fn() { err_msg.get() != "" }, fn(e) {
        @sf.words_node(e, fn() { err_msg.get() }, fn() { st_mcp_err }) |> ignore
      })
    },
    fn(v, shut) {
      @sf.button_node(v, fn() { @sf.t("common.cancel") }, shut, tone=Ghost, disabled=fn() { saving.get() }) |> ignore
      @sf.button_node(
        v,
        fn() { @sf.t("common.save") },
        fn() {
          if saving.untracked() {
            return
          }
          let gn = git_identity_trim(f_name.text())
          let ge = git_identity_trim(f_email.text())
          // (both emptied: the identity cleared, as the field's hint says; nothing set yet, nothing to save)
          if gn == "" && ge == "" {
            if !is_configured {
              err_msg.set(@sf.t("web-pages.workspace.gitIdentityValueRequired"))
              return
            }
            err_msg.set("")
            @settings.act(
              core,
              @sf.t("web-pages.workspace.gitIdentityClear"),
              "gitIdentity.clearMine",
              obj([("workspace", str(workspace_id))]),
              done=@sf.t("web-pages.workspace.gitIdentityCleared"),
            )
            shut()
            return
          }
          if !git_identity_single_line(gn) {
            err_msg.set(@sf.t("web-pages.workspace.gitIdentityNameInvalid"))
            return
          }
          if ge != "" && !git_identity_valid_email(ge) {
            err_msg.set(@sf.t("web-pages.workspace.gitIdentityEmailInvalid"))
            return
          }
          err_msg.set("")
          saving.set(true)
          let params : Array[(String, Json)] = [
            ("workspace", str(workspace_id)),
            ("gitName", str(gn)),
            ("gitEmail", str(ge)),
          ]
          (core.call)("gitIdentity.setMine", obj(params), fn(res) {
            saving.set(false)
            match res {
              Ok(_) => {
                (core.say)(@sf.t("web-pages.workspace.gitIdentitySaved"))
                shut()
              }
              Err(e) => err_msg.set(error_text(e))
            }
          })
        },
        tone=Primary,
        busy=fn() { saving.get() },
      )
      |> ignore
    },
  )
}
