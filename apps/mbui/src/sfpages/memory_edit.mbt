// A memory page's file as a person edits it (memory_doc's 编辑): MEMORY.md, or a team skill's SKILL.md or a Markdown
// page beside it, its whole text in one field (no card around it), saved with the hash of what was read
// (`memory.put`, share/memory.ts `edit`) so a change made meanwhile by an agent or another station is told, to be
// read again or written over, never lost unasked.

///|
/// Where a file of the memory stops being sent to the other stations (share/memory.ts FILE_MOST): past it, not saved.
let memory_file_most : Int = 524288

///|
/// How much of MEMORY.md a session is given (station/src/share/AGENTS.md): past it, said.
let memory_injected_most : Int = 16384

///|
/// What a person edits of a memory page, as `m` (the `memory` topic) says it now: the file in view (`skill` "" the
/// global memory; else the skill's SKILL.md on its 总览, or the Markdown page in view of its others, `key` and `at`
/// memory_doc's) and its whole text. None for what is not a person's to write here: a station's built-in skill,
/// another station's shared one (a copy: edited where it is kept), a page that is not Markdown.
fn memory_edit_target(m : Json?, key : String, skill : String, at : Int) -> (String, String)? {
  guard m is Some(_) else { return None }
  if skill == "" {
    return Some(("MEMORY.md", text(field(m, "global"), "text")))
  }
  let all = items(m, "skills")
  let kv = match all.search_by(fn(x) { text(Some(x), "name") == skill }) {
    Some(i) => Some(all[i])
    None => return None
  }
  guard !flag(kv, "builtin") && text(field(kv, "share"), "role") != "user" else { return None }
  let pages = items(kv, "pages")
  let page = text(pages.get(doc_shown_at(key, at, pages.length())), "key")
  if page == "" {
    return Some(("skills/" + skill + "/SKILL.md", text(kv, "text")))
  }
  guard page.has_suffix(".md") && !page.contains("/") && !page.has_prefix("SKILL.conflict-") else { return None }
  let files = items(kv, "files")
  match files.search_by(fn(x) { text(Some(x), "name") == page }) {
    Some(i) => Some(("skills/" + skill + "/" + page, text(Some(files[i]), "text")))
    None => None
  }
}

///|
/// The file at `path` (memory_edit_target's) in `m` as the station says it now, and its whole text; None where it is
/// gone.
fn memory_edit_by_path(m : Json?, path : String) -> (String, String)? {
  guard m is Some(_) else { return None }
  if path == "MEMORY.md" {
    return Some((path, text(field(m, "global"), "text")))
  }
  let parts = path.split("/").map(fn(p) { p.to_owned() }).collect()
  guard parts.length() == 3 else { return None }
  let skills = items(m, "skills")
  let kv = match skills.search_by(fn(x) { text(Some(x), "name") == parts[1] }) {
    Some(i) => Some(skills[i])
    None => return None
  }
  if parts[2] == "SKILL.md" {
    return Some((path, text(kv, "text")))
  }
  let files = items(kv, "files")
  match files.search_by(fn(x) { text(Some(x), "name") == parts[2] }) {
    Some(i) => Some((path, text(Some(files[i]), "text")))
    None => None
  }
}

///|
/// Whether the viewer may write the memory kept on `address`: not a read-only member, and that station online.
fn memory_writable(core : Core, here : () -> Here, address : String) -> Bool {
  let role = text(workspace_view(core, here()).value, "role")
  guard role != "" && role != "viewer" else { return false }
  match @settings.stations_of(core, here()).value {
    Some(Array(rows)) =>
      rows.iter().any(fn(r) { text(Some(r), "station") == address && flag(Some(r), "online") })
    _ => false
  }
}

///|
/// Whether a station's 404 for PUT /memory says the skill is gone (share/memory.ts `edit`'s words), not that the
/// station has no such route.
fn memory_edit_gone(message : String) -> Bool {
  message.contains("no such skill") || message.contains("no skills here")
}

///|
/// How many bytes `s` is in UTF-8 (what the station counts against memory_file_most).
fn utf8_bytes(s : String) -> Int {
  let mut n = 0
  for c in s {
    let u = c.to_int()
    n = n + (if u < 0x80 { 1 } else if u < 0x800 { 2 } else if u < 0x10000 { 3 } else { 4 })
  }
  n
}

///|
/// `n` bytes as people read a file's size: 812 B, 4.2 KB, 1.3 MB.
fn size_words(n : Int) -> String {
  let tenths = fn(x : Int, unit : Int) {
    let t = (x * 10 + unit / 2) / unit
    let whole = t / 10
    if whole >= 100 || t % 10 == 0 {
      whole.to_string()
    } else {
      whole.to_string() + "." + (t % 10).to_string()
    }
  }
  if n < 1024 {
    n.to_string() + " B"
  } else if n < 1024 * 1024 {
    tenths(n, 1024) + " KB"
  } else {
    tenths(n, 1024 * 1024) + " MB"
  }
}

///|
/// A file of the memory being edited (memory_doc's): which (`path`), what it said as read (`base`), the field and how
/// many bytes it holds, whether it changed, is being saved, was changed elsewhere meanwhile (`conflict`: the page's
/// read of it differing from `base`, or the station refusing the save with 409), and why a save failed.
priv struct MemoryEdit {
  editing : @signals.Signal[Bool]
  path : @signals.Signal[String]
  base : Ref[String]
  /// What the page's read of the file said last: a change of it (not of `base`) is a change made elsewhere.
  seen : Ref[String?]
  field : @ui.Field
  bytes : @signals.Signal[Int]
  changed : @signals.Signal[Bool]
  saving : @signals.Signal[Bool]
  reloading : @signals.Signal[Bool]
  conflict : @signals.Signal[Bool]
  failed : @signals.Signal[String]
}

///|
fn MemoryEdit::new() -> MemoryEdit {
  {
    editing: @signals.signal(false),
    path: @signals.signal(""),
    base: Ref(""),
    seen: Ref(None),
    field: @ui.Field::new(),
    bytes: @signals.signal(0),
    changed: @signals.signal(false),
    saving: @signals.signal(false),
    reloading: @signals.signal(false),
    conflict: @signals.signal(false),
    failed: @signals.signal(""),
  }
}

///|
/// Editing `t` (its path and its text as read) from now.
fn MemoryEdit::start(self : MemoryEdit, t : (String, String)) -> Unit {
  self.path.set(t.0)
  self.base.val = t.1
  self.seen.val = Some(t.1)
  self.field.set(t.1)
  self.bytes.set(utf8_bytes(t.1))
  self.changed.set(false)
  self.conflict.set(false)
  self.failed.set("")
  self.editing.set(true)
}

///|
/// Back to reading.
fn MemoryEdit::stop(self : MemoryEdit) -> Unit {
  self.editing.set(false)
  self.saving.set(false)
  self.reloading.set(false)
  self.conflict.set(false)
  self.failed.set("")
}

///|
/// Whether what is in the field is not what was read.
fn MemoryEdit::dirty(self : MemoryEdit) -> Bool {
  self.editing.untracked() && self.field.text() != self.base.val
}

///|
/// The field's words changed to `s`.
fn MemoryEdit::edited(self : MemoryEdit, s : String) -> Unit {
  // (what comes while it is read again is let go with the rest: the field is the file read)
  guard !self.reloading.untracked() else { return }
  self.bytes.set(utf8_bytes(s))
  self.changed.set(s != self.base.val)
}

///|
/// The file read again from `address` (重新加载 on a conflict: asked of the station, not taken from what the page read
/// last, which a refusal may not have brought up to date) into the field, the person's edits let go; gone meanwhile,
/// back to reading, said so. Not read, why under the field.
fn MemoryEdit::reload(self : MemoryEdit, core : Core, address : String, shown : () -> (String, String)?) -> Unit {
  guard !self.reloading.untracked() && !self.saving.untracked() else { return }
  self.reloading.set(true)
  self.failed.set("")
  (core.call)("memory.get", Json::object({ "station": str(address) }), fn(res) {
    guard self.reloading.untracked() else { return }
    self.reloading.set(false)
    match res {
      // (the file being edited, by its path: what the page shows may have moved meanwhile)
      Ok(v) =>
        match memory_edit_by_path(Some(v), self.path.untracked()) {
          Some(t) => {
            self.start(t)
            // (what the page reads now, newer or not yet: its next change is what tells of another)
            self.seen.val = @signals.untracked(shown).map(fn(s) { s.1 })
          }
          None => {
            self.stop()
            (core.say)(@sf.t("web-main.memory.gone"))
          }
        }
      Err(e) => self.failed.set(@sf.t("web-main.memory.failed", args=[("error", text(Some(e), "message"))]))
    }
  })
}

///|
/// What the page reads of the file in view (`target`), watched in `v` while it is edited: a change of it to a text
/// other than the one edited, come while not saving, is a change made elsewhere.
fn MemoryEdit::watch(self : MemoryEdit, v : @view.View, target : () -> (String, String)?) -> Unit {
  v.reacts(
    fn() {
      if self.editing.get() {
        target().map(fn(t) { t.1 })
      } else {
        None
      }
    },
    fn(now) {
      match now {
        Some(t) if self.editing.untracked() && self.seen.val != Some(t) => {
          self.seen.val = Some(t)
          if !self.saving.untracked() && t != self.base.val {
            self.conflict.set(true)
          }
        }
        _ => ()
      }
    },
  )
}

///|
/// What is in the field saved to `address`'s file: with the hash of what was read, or over whatever is there
/// (`force`, 覆盖保存). Saved, back to reading and said so; refused for a change made meanwhile, that conflict shown;
/// else why, under the field.
fn MemoryEdit::save(self : MemoryEdit, core : Core, address : String, force : Bool) -> Unit {
  guard self.editing.untracked() && !self.saving.untracked() && self.bytes.untracked() <= memory_file_most else {
    return
  }
  let params : Map[String, Json] = {
    "station": str(address),
    "path": str(self.path.untracked()),
    "text": str(self.field.text()),
  }
  if !force {
    params["baseHash"] = str(@zip.sha256(@utf8.encode(self.base.val)))
  }
  self.saving.set(true)
  self.failed.set("")
  (core.call)("memory.put", Json::object(params), fn(res) {
    self.saving.set(false)
    match res {
      Ok(_) => {
        self.stop()
        (core.say)(@sf.t("web-main.memory.saved"))
      }
      Err(e) => {
        let status = match field(Some(e), "status") {
          Some(Number(n, ..)) => n.to_int()
          _ => 0
        }
        let code = text(Some(e), "code")
        if status == 409 || code == "http_409" || code == "conflict" {
          self.conflict.set(true)
        } else if (status == 404 || code == "http_404") && memory_edit_gone(text(Some(e), "message")) {
          // (the skill gone meanwhile, as the station says it: not a station from before)
          self.failed.set(@sf.t("web-main.memory.gone"))
        } else if status == 404 || status == 405 || code == "http_404" || code == "http_405" {
          // (a station from before PUT /memory: what to do)
          self.failed.set(@sf.t("web-main.memory.edit.oldStation"))
        } else {
          self.failed.set(@sf.t("web-main.memory.edit.failed", args=[("error", text(Some(e), "message"))]))
        }
      }
    }
  })
}

///|
/// The file being edited in node `v` (memory_doc's "edit" block): which it is and how large, what its size means,
/// a change made meanwhile with its two ways on, the field (no card around it), and 保存 with
/// 取消 under it (保存 kept at the foot's start as they go on to a line over it where there is not the room).
fn memory_edit_node(
  v : @view.View,
  core : Core,
  address : String,
  edit : MemoryEdit,
  target : () -> (String, String)?,
  name : String,
  cancel : () -> Unit,
) -> Unit {
  let over = fn() { edit.bytes.get() > memory_file_most }
  v.box(fn(col) {
    @sf.style_node(col, fn() { me_col })
    @sf.words_node(col, fn() { edit.path.get() + " · " + size_words(edit.bytes.get()) }, fn() { me_meta }) |> ignore
    col.show(over, fn(w) {
      @sf.words_node(w, fn() { @sf.t("web-main.memory.edit.tooLarge") }, fn() { me_danger }) |> ignore
    })
    col.show(
      fn() { !over() && edit.path.get() == "MEMORY.md" && edit.bytes.get() > memory_injected_most },
      fn(w) { @sf.words_node(w, fn() { @sf.t("web-main.memory.edit.big") }, fn() { me_warn }) |> ignore },
    )
    col.show(fn() { edit.conflict.get() }, fn(cf) {
      @sf.style_node(cf, fn() { me_conflict })
      @sf.words_node(cf, fn() { @sf.t("web-main.memory.edit.conflict") }, fn() { me_warn }) |> ignore
      cf.box(fn(btns) {
        @sf.style_node(btns, fn() { me_buttons })
        btns.wraps(By(fn() { Some(@sf.ask_foot_lines()) }), reverse=true) |> ignore
        @sf.button_node(
          btns,
          fn() { @sf.t("web-main.memory.edit.overwrite") },
          fn() { edit.save(core, address, true) },
          tone=@sf.Tone::Primary,
          busy=fn() { edit.saving.get() },
          disabled=fn() { edit.saving.get() || edit.reloading.get() || over() },
        )
        |> ignore
        @sf.button_node(
          btns,
          fn() { @sf.t("web-main.memory.edit.reload") },
          fn() { edit.reload(core, address, target) },
          busy=fn() { edit.reloading.get() },
          disabled=fn() { edit.saving.get() || edit.reloading.get() },
        )
        |> ignore
      })
      |> ignore
    })
    @sf.textarea_node(
      col,
      edit.field,
      rows=12,
      most=28,
      label=name,
      placeholder=@sf.t("web-main.memory.edit.placeholder"),
      disabled=fn() { edit.saving.get() || edit.reloading.get() },
      edited=fn(s) { edit.edited(s) },
    )
    |> ignore
    col.show(fn() { edit.failed.get() != "" }, fn(w) {
      @sf.words_node(w, fn() { edit.failed.get() }, fn() { me_danger }) |> ignore
    })
    col.box(fn(foot) {
      @sf.style_node(foot, fn() { me_buttons })
      foot.wraps(By(fn() { Some(@sf.ask_foot_lines()) }), reverse=true) |> ignore
      @sf.button_node(
        foot,
        fn() { @sf.t("common.save") },
        fn() { edit.save(core, address, false) },
        tone=@sf.Tone::Primary,
        busy=fn() { edit.saving.get() && !edit.conflict.get() },
        disabled=fn() { !edit.changed.get() || edit.saving.get() || edit.conflict.get() || over() },
      )
      |> ignore
      @sf.button_node(foot, fn() { @sf.t("common.cancel") }, cancel, disabled=fn() { edit.saving.get() }) |> ignore
    })
    |> ignore
  })
  |> ignore
}

// ── styles ──────────────────────────────────────────────

///|
/// The edit's parts, 12 apart.
// kept across runs: a value (no field of it changes)
let me_col : @ui.Style = @ui.css("w=Full gap=S3")

///|
/// Its buttons in a row, 8 apart.
// kept across runs: a value (no field of it changes)
let me_buttons : @ui.Style = @ui.css("row w=Full gap=S2 align=ACenter")

///|
/// The change made meanwhile and its two ways on, 8 apart.
// kept across runs: a value (no field of it changes)
let me_conflict : @ui.Style = @ui.css("w=Full gap=S2")

///|
// kept across runs: a value (no field of it changes)
let me_meta : @ui.TextStyle = @ui.text_style(size=Meta, leading=L6, color=Muted, w=Full, tabular=true)

///|
// kept across runs: a value (no field of it changes)
let me_warn : @ui.TextStyle = @ui.text_style(size=Meta, leading=L6, color=WarnInk, w=Full)

///|
// kept across runs: a value (no field of it changes)
let me_danger : @ui.TextStyle = @ui.text_style(size=Meta, leading=L6, color=Danger, w=Full)
