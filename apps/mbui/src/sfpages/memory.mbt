// 记忆, one page in every frame: the workspace's shared memory (MEMORY.md and skills, kept level across every station of
// the workspace), read from an online station of the workspace: its global memory (with its latest diff inline), its
// projects', the other skills (the station's built-in ones folded in a row), each row showing its recent diff and
// opening its page.

///|
/// Which station of the workspace to read the shared memory from: the first online station, else the first station.
fn memory_station(stations : Array[Json]) -> String {
  for s in stations {
    if flag(Some(s), "online") {
      return text(Some(s), "station")
    }
  }
  if stations.length() > 0 {
    text(Some(stations[0]), "station")
  } else {
    ""
  }
}

///|
/// One parsed diff line of a memory row's recent change, computed once when the `memory` topic arrives so recycled diff
/// rows update their lines in place without re-scanning JSON or rebuilding boxes.
#derive(Eq)
priv struct MemoryDiffLine {
  index : Int
  mark : String
  line : String
  is_first : Bool
  is_last : Bool
}

///|
fn parse_memory_diff(raw : Array[Json]) -> Array[MemoryDiffLine] {
  let pairs : Array[(String, String)] = []
  for r in raw {
    match r {
      Array([String(mark), String(line)]) => pairs.push((mark, line))
      _ => ()
    }
  }
  let n = pairs.length()
  pairs.mapi(fn(i, pair) { { index: i, mark: pair.0, line: pair.1, is_first: i == 0, is_last: i + 1 == n } })
}

///|
/// One virtualized row on 记忆 (global section, project skill, other skill, or unfolded built-in skill), compared by
/// value so unchanged rows skip downstream bindings when the `memory` topic refreshes or built-ins fold/unfold.
#derive(Eq)
priv struct MemoryRow {
  title : String
  sub : String
  value : String
  changed : String
  diff : Array[MemoryDiffLine]
  skill : String
  section_idx : Int
  piece : @sf.CardPiece
}

///|
fn empty_memory_row() -> MemoryRow {
  {
    title: "",
    sub: "",
    value: "",
    changed: "",
    diff: [],
    skill: "",
    section_idx: 0,
    piece: @sf.CardWhole,
  }
}

///|
/// Single-pass parsed memory sections and skill buckets, independent of `builtin_open` so toggling the built-in fold
/// does not re-parse JSON or rebuild unrelated sections.
#derive(Eq)
priv struct MemoryParsed {
  loaded : Bool
  global_size : String
  global_rows : Array[(String, MemoryRow)]
  project_rows : Array[(String, MemoryRow)]
  other_skills : Array[(String, MemoryRow)]
  builtin_skills : Array[(String, MemoryRow)]
  builtin_names : Array[String]
}

///|
/// Active block keys and O(1) row lookup for 记忆's virtualized list, updated when `MemoryParsed` or `builtin_open`
/// changes.
#derive(Eq)
priv struct MemoryPageModel {
  keys : Array[String]
  rows : Map[String, MemoryRow]
  builtin_fold_piece : @sf.CardPiece
}

///|
fn memory_skill_row(k : Json) -> (String, MemoryRow) {
  let kv = Some(k)
  let name = text(kv, "name")
  let diff = parse_memory_diff(items(kv, "diff"))
  (
    name,
    {
      title: name,
      sub: if diff.length() > 0 { "" } else { text(kv, "line") },
      value: text(kv, "size"),
      changed: text(kv, "whenChanged"),
      diff,
      skill: name,
      section_idx: 0,
      piece: @sf.CardWhole,
    },
  )
}

///|
fn parse_memory_value(m : Json?) -> MemoryParsed {
  match m {
    None =>
      {
        loaded: false,
        global_size: "",
        global_rows: [],
        project_rows: [],
        other_skills: [],
        builtin_skills: [],
        builtin_names: [],
      }
    Some(_) => {
      let global = field(m, "global")
      let global_size = text(global, "size")
      let global_sections = items(global, "sections")
      let g_total = global_sections.length()
      let global_rows : Array[(String, MemoryRow)] = []
      for i, sec in global_sections {
        let sec_json = Some(sec)
        let d = items(sec_json, "diff")
        let diff = parse_memory_diff(
          if d.length() > 0 {
            d
          } else if i == 0 {
            items(global, "diff")
          } else {
            []
          },
        )
        let c = text(sec_json, "whenChanged")
        let changed = if c != "" {
          c
        } else if i == 0 {
          text(global, "whenChanged")
        } else {
          ""
        }
        let words = text(sec_json, "text")
        let g_prefix = if diff.is_empty() { "g/" } else { "gd/" }
        global_rows.push(
          (
            g_prefix + i.to_string(),
            {
              title: text(sec_json, "title"),
              sub: if diff.length() > 0 { "" } else { section_line(words) },
              value: text(sec_json, "note"),
              changed,
              diff,
              skill: "",
              section_idx: i,
              piece: @sf.card_piece_of(i, g_total),
            },
          ),
        )
      }
      let proj_raw : Array[(String, MemoryRow)] = []
      let other_raw : Array[(String, MemoryRow)] = []
      let builtin_raw : Array[(String, MemoryRow)] = []
      let builtin_names : Array[String] = []
      let seen_p : Map[String, Bool] = Map([])
      let seen_s : Map[String, Bool] = Map([])
      let seen_b : Map[String, Bool] = Map([])
      let unique_key = fn(seen : Map[String, Bool], prefix : String, name : String) -> String {
        let base = prefix + name
        if seen.get(base) is None {
          seen[base] = true
          return base
        }
        let mut n = 1
        while true {
          let cand = base + "#" + n.to_string()
          if seen.get(cand) is None {
            seen[cand] = true
            return cand
          }
          n += 1
        }
        base
      }
      for k in items(m, "skills") {
        let grp = text(Some(k), "group")
        if grp == "project" {
          let (name, row) = memory_skill_row(k)
          proj_raw.push((unique_key(seen_p, if row.diff.is_empty() { "p/" } else { "pd/" }, name), row))
        } else if grp == "skill" {
          let (name, row) = memory_skill_row(k)
          other_raw.push((unique_key(seen_s, if row.diff.is_empty() { "s/" } else { "sd/" }, name), row))
        } else if grp == "builtin" {
          let (name, row) = memory_skill_row(k)
          builtin_names.push(name)
          builtin_raw.push((unique_key(seen_b, if row.diff.is_empty() { "b/" } else { "bd/" }, name), row))
        }
      }
      let p_total = proj_raw.length()
      let project_rows : Array[(String, MemoryRow)] = []
      for i, item in proj_raw {
        project_rows.push((item.0, { ..item.1, piece: @sf.card_piece_of(i, p_total) }))
      }
      {
        loaded: true,
        global_size,
        global_rows,
        project_rows,
        other_skills: other_raw,
        builtin_skills: builtin_raw,
        builtin_names,
      }
    }
  }
}

///|
fn build_memory_page_model(p : MemoryParsed, builtin_open : Bool) -> MemoryPageModel {
  if !p.loaded {
    return { keys: ["waiting"], rows: Map([]), builtin_fold_piece: @sf.CardWhole }
  }
  let keys : Array[String] = []
  let rows : Map[String, MemoryRow] = Map([])
  if p.global_rows.is_empty() {
    keys.push("global_empty")
  } else {
    keys.push("global_head")
    for item in p.global_rows {
      keys.push(item.0)
      rows[item.0] = item.1
    }
  }
  if p.project_rows.is_empty() {
    keys.push("projects_empty")
  } else {
    keys.push("projects_head")
    for item in p.project_rows {
      keys.push(item.0)
      rows[item.0] = item.1
    }
  }
  let n_other = p.other_skills.length()
  let n_builtin = p.builtin_skills.length()
  let mut builtin_fold_piece = @sf.CardWhole
  if n_other + n_builtin > 0 {
    keys.push("others_head")
    let total = n_other + (if n_builtin > 0 { 1 } else { 0 }) + (if builtin_open { n_builtin } else { 0 })
    let mut pos = 0
    for item in p.other_skills {
      let row = { ..item.1, piece: @sf.card_piece_of(pos, total) }
      keys.push(item.0)
      rows[item.0] = row
      pos += 1
    }
    if n_builtin > 0 {
      builtin_fold_piece = @sf.card_piece_of(pos, total)
      keys.push("builtin_fold")
      pos += 1
    }
    if builtin_open {
      for item in p.builtin_skills {
        let row = { ..item.1, piece: @sf.card_piece_of(pos, total) }
        keys.push(item.0)
        rows[item.0] = row
        pos += 1
      }
    }
  }
  { keys, rows, builtin_fold_piece }
}

///|
fn memory_is_reused_row(key : String) -> Int? {
  if key.has_prefix("g/") || key.has_prefix("p/") || key.has_prefix("s/") || key.has_prefix("b/") {
    Some(0)
  } else if key.has_prefix("gd/") || key.has_prefix("pd/") || key.has_prefix("sd/") || key.has_prefix("bd/") {
    Some(1)
  } else {
    None
  }
}

///|
/// One virtualized memory row block (reused across global sections, project skills, other skills, and unfolded
/// built-in skills): reads `key()` reactively so off-screen rows recycle cleanly without rebuilding nodes.
/// Plain rows (`has_diff == false`, reuse kind 0) omit the `below` diff container and its bindings entirely.
fn memory_virtual_row_node(
  b : @view.View,
  core : Core,
  address : () -> String,
  model : @signals.Computed[MemoryPageModel],
  key : () -> String,
  has_diff : Bool,
) -> Unit {
  let row = @signals.computed(fn(prev : MemoryRow?) {
    match model.get().rows.get(key()) {
      Some(r) => r
      None => prev.unwrap_or_else(empty_memory_row)
    }
  })
  b.grow(Is(1.0)) |> ignore
  let press = fn() {
    let r = @signals.untracked(fn() { row.get() })
    (core.push)(MemoryDoc(@signals.untracked(address), r.skill, r.section_idx))
  }
  @sf.card_piece_node(b, fn() { row.get().piece }, wide_group=true, fn(card) {
    if has_diff {
      memory_row_node(
        card,
        fn() { row.get().title },
        fn() { "" },
        fn() { row.get().value },
        changed=fn() { row.get().changed },
        diff=fn() { row.get().diff },
        press,
      )
    } else {
      memory_row_node(
        card,
        fn() { row.get().title },
        fn() { row.get().sub },
        fn() { row.get().value },
        changed=fn() { row.get().changed },
        press,
      )
    }
  })
}

///|
/// Shared virtualized page implementation for `memories_node` and `memory_node`: one block per section heading or card
/// row (`@sf.card_piece_node`), with off-screen row block reuse (`reused` / `make_reused`) so workspaces with dozens
/// of skills and inline diffs open in O(viewport) time instead of laying out every skill synchronously.
fn memory_page_node(
  v : @view.View,
  core : Core,
  title : () -> String,
  address : () -> String,
  read : () -> @settings.MemoryRead,
  error : () -> String,
  writable : () -> Bool,
  on_back~ : () -> Unit,
  frame~ : () -> PageFrame,
  lead? : () -> String,
  about? : () -> String,
  said? : (@sf.PageSaid) -> Unit,
  width? : () -> Double,
  tips? : @sf.TipLayer,
) -> Unit {
  let parsed = @signals.computed(fn(_) { parse_memory_value(read().value) })
  let model = @signals.computed(fn(_) {
    let p = parsed.get()
    let open = if p.loaded && !p.builtin_skills.is_empty() {
      @settings.builtin_open_of(address())
    } else {
      false
    }
    build_memory_page_model(p, open)
  })
  @sf.page_node(
    v,
    title,
    on_back~,
    frame~,
    lead?,
    about?,
    said?,
    width?,
    tips?,
    fn() { model.get().keys },
    fn(b, key) {
      match key {
        "waiting" =>
          @sf.waiting_node(
            b,
            fn(s) { memory_body_node(s, core.quiet(), fn() { "sample" }, fn() { Some(memory_sample()) }) },
            error~,
          )
        // (none yet: who may write it starts it here, its page opening to be written)
        "global_empty" =>
          @sf.section_node(
            b,
            fn() { @sf.t("web-main.memory.global") },
            note=fn() { join([@sf.t("web-main.memory.global.when"), parsed.get().global_size], " · ") },
            fn(s) {
              s.switch_by(writable, fn(w, can) {
                if can {
                  @sf.group_node(w, fn(g) {
                    @sf.link_row_node(g, fn() { @sf.t("web-main.memory.edit.add") }, fn() {
                      let a = @signals.untracked(address)
                      memory_edit_on_open.val = Some("memory-doc/" + a + "/")
                      (core.push)(MemoryDoc(a, "", 0))
                    })
                  })
                } else {
                  @sf.section_none_node(w, fn() { @sf.t("web-main.memory.empty") })
                }
              })
            },
          )
        "global_head" =>
          @sf.section_heading_node(
            b,
            fn() { @sf.t("web-main.memory.global") },
            note=fn() { join([@sf.t("web-main.memory.global.when"), parsed.get().global_size], " · ") },
          )
        "projects_empty" =>
          @sf.section_node(
            b,
            fn() { @sf.t("web-main.memory.projects") },
            note=fn() { @sf.t("web-main.memory.projects.when") },
            fn(s) { @sf.section_none_node(s, fn() { @sf.t("web-main.memory.projects.none") }) },
          )
        "projects_head" =>
          @sf.section_heading_node(
            b,
            fn() { @sf.t("web-main.memory.projects") },
            note=fn() { @sf.t("web-main.memory.projects.when") },
          )
        "others_head" =>
          @sf.section_heading_node(
            b,
            fn() { @sf.t("web-main.memory.others") },
            note=fn() { @sf.t("web-main.memory.others.when") },
          )
        "builtin_fold" => {
          let open = fn() { @settings.builtin_open_of(address()) }
          b.grow(Is(1.0)) |> ignore
          @sf.card_piece_node(b, fn() { model.get().builtin_fold_piece }, wide_group=true, fn(card) {
            memory_row_node(
              card,
              fn() { @sf.t("web-main.memory.builtin") },
              fn() {
                if open() {
                  ""
                } else {
                  join(parsed.get().builtin_names, @sf.t("web-main.list.separator"))
                }
              },
              fn() {
                @sf.t("web-main.memory.count", args=[("n", parsed.get().builtin_skills.length().to_string())])
              },
              folds=open,
              fn() { @settings.builtin_turn(@signals.untracked(address)) },
            )
          })
        }
        _ => memory_virtual_row_node(b, core, address, model, fn() { key }, memory_is_reused_row(key) == Some(1))
      }
    },
    reused=memory_is_reused_row,
    make_reused=fn(b, kind, key) { memory_virtual_row_node(b, core, address, model, key, kind == 1) },
  )
}

///|
/// 记忆 made once as nodes (page_node, laid out by the `width` its frame gives it, narrow where none is given) in node
/// `v`: the workspace's shared memory (its global memory by its parts, its projects', the other skills with the
/// built-in ones folded in a row), each row opening its page.
pub fn memories_node(
  v : @view.View,
  core : Core,
  here : () -> @settings.Here,
  on_back~ : () -> Unit,
  frame~ : () -> PageFrame,
  said? : (@sf.PageSaid) -> Unit,
  width? : () -> Double,
) -> Unit {
  let topic = fn() { @settings.stations_of(core, here()) }
  let stations = fn() {
    match topic().value {
      Some(Array(a)) => a
      _ => []
    }
  }
  let address = fn() { memory_station(stations()) }
  let read = fn() {
    let a = address()
    if a == "" {
      ({ value: None, error: "" } : @settings.MemoryRead)
    } else {
      memory_of(core, a)
    }
  }
  memory_page_node(
    v,
    core,
    fn() { @sf.t("web-pages.settings.memory.title") },
    address,
    read,
    fn() {
      let e = read().error
      if e != "" {
        @sf.t("web-main.memory.failed", args=[("error", e)])
      } else {
        match topic().error {
          Some(te) => error_text(te)
          None => ""
        }
      }
    },
    fn() { address() != "" && memory_writable(core, here, address()) },
    on_back~,
    frame~,
    lead=fn() { @sf.t("android-misc.memory.note") },
    said?,
    width?,
  )
}

///|
/// One station's memory (kept for compatibility with direct station memory routes).
pub fn memory_node(
  v : @view.View,
  core : Core,
  here : () -> @settings.Here,
  address : String,
  on_back~ : () -> Unit,
  frame~ : () -> PageFrame,
  said? : (@sf.PageSaid) -> Unit,
  width? : () -> Double,
  tips? : @sf.TipLayer,
) -> Unit {
  let topic = fn() { @settings.stations_of(core, here()) }
  let stations = fn() {
    match topic().value {
      Some(Array(a)) => a
      _ => []
    }
  }
  let read = fn() { memory_of(core, address) }
  let title = fn() {
    for s in stations() {
      if text(Some(s), "station") == address {
        return text(Some(s), "name")
      }
    }
    @sf.t("web-pages.settings.memory.title")
  }
  memory_page_node(
    v,
    core,
    title,
    fn() { address },
    read,
    fn() {
      let e = read().error
      if e == "" {
        ""
      } else {
        @sf.t("web-main.memory.failed", args=[("error", e)])
      }
    },
    fn() { memory_writable(core, here, address) },
    on_back~,
    frame~,
    about=fn() { @sf.t("web-pages.settings.memory.lead") },
    said?,
    width?,
    tips?,
  )
}

///|
/// The waiting-skeleton body for `waiting_node` (renders `memory_sample()` in its bones: no diffs or live changes).
fn memory_body_node(
  v : @view.View,
  core : Core,
  address : () -> String,
  m : () -> Json?,
) -> Unit {
  let skills = fn(group : String) { items(m(), "skills").filter(fn(k) { text(Some(k), "group") == group }) }
  let skill_rows = fn(g : @view.View, group : () -> Array[Json]) {
    g.each(group, fn(k) { text(Some(k), "name") }, fn(row, k) {
      let kv = fn() { Some(k.get()) }
      memory_row_node(
        row,
        fn() { text(kv(), "name") },
        fn() { text(kv(), "line") },
        fn() { text(kv(), "size") },
        fn() { (core.push)(MemoryDoc(@signals.untracked(address), text(kv(), "name"), 0)) },
      )
    })
  }
  let global = fn() { field(m(), "global") }
  @sf.section_node(
    v,
    fn() { @sf.t("web-main.memory.global") },
    note=fn() { join([@sf.t("web-main.memory.global.when"), text(global(), "size")], " · ") },
    fn(s) {
      @sf.group_node(s, fn(g) {
        g.each(fn() { sections_of(m()).mapi(fn(i, x) { (i, x) }) }, fn(x) { x.0.to_string() }, fn(row, x) {
          let i = @signals.untracked(fn() { x.get().0 })
          memory_row_node(
            row,
            fn() { x.get().1.0 },
            fn() { section_line(x.get().1.1) },
            fn() { x.get().1.2 },
            fn() { (core.push)(MemoryDoc(@signals.untracked(address), "", i)) },
          )
        })
      })
    },
  )
  @sf.section_node(v, fn() { @sf.t("web-main.memory.projects") }, note=fn() { @sf.t("web-main.memory.projects.when") }, fn(
    s,
  ) {
    @sf.group_node(s, fn(g) { skill_rows(g, fn() { skills("project") }) })
  })
  @sf.section_node(v, fn() { @sf.t("web-main.memory.others") }, note=fn() { @sf.t("web-main.memory.others.when") }, fn(
    s,
  ) {
    @sf.group_node(s, fn(g) { skill_rows(g, fn() { skills("skill") }) })
  })
}

///|
/// The first summary line of a global memory section (`words`), without a leading Markdown list marker.
fn section_line(words : String) -> String {
  for l in words.split("\n") {
    let s = l.trim(chars=" \t").to_owned()
    if s != "" && !s.has_prefix("#") {
      if s.has_prefix("- ") || s.has_prefix("* ") || s.has_prefix("+ ") {
        return s.unsafe_substring(start=2, end=s.length()).trim(chars=" \t").to_owned()
      }
      return s
    }
  }
  ""
}

///|
/// Renders a recent diff block inside a memory row's `below` slot, standing `corner_inset` (8) in from the row's
/// sides and foot so its `small_corner` (10) is concentric with the row's `row_corner` (18) and the card's `22`, while
/// its 8px inner padding aligns its gutter mark with the row's title at `text_in` (16).
fn memory_diff_below_node(parent : @view.View, diff : () -> Array[MemoryDiffLine]) -> Unit {
  parent.box(fn(col) {
    col
    .grow(Is(1.0))
    .shrink(Is(1.0))
    .min_width(Is(Some(0.0)))
    .margin(Is(@sf.row_below_inset(parent)))
    |> ignore
    memory_diff_node(col, diff)
  })
  |> ignore
}

///|
// kept across runs: a value (no field of it changes)
let memory_diff_box : @ui.Style = tool_diff.then(@ui.css("px=S2"))

///|
// kept across runs: a value (no field of it changes)
let memory_diff_line : @ui.Style = @ui.css("row w=Full px=S2")

///|
// kept across runs: a value (no field of it changes)
let memory_diff_out : @ui.Style = memory_diff_line.then(@ui.css("bg=DangerBg"))

///|
// kept across runs: a value (no field of it changes)
let memory_diff_head : @ui.Style = memory_diff_line.then(@ui.css("pt=S1"))

///|
/// Renders the diff lines of a memory row's recent change in `v`, keyed by line index so recycled diff rows update
/// their lines in place without tearing down and rebuilding boxes.
fn memory_diff_node(v : @view.View, diff : () -> Array[MemoryDiffLine]) -> Unit {
  let mark_w = @sf.diff_line_in.px() - @sf.diff_mark_in.px()
  steps_box_node(v, memory_diff_box, fn(d) {
    d.each(diff, fn(x) { x.index }, fn(l, entry) {
      l.margin(Is((-8.0, 0.0, -8.0, 0.0))) |> ignore
      @sf.style_node(l, fn() {
        let e = entry.get()
        let base = match e.mark {
          "-" => memory_diff_out
          "+" => memory_diff_line.then(@ui.style(bg=Data(@sf.theme().p.green_bg)))
          "@" => memory_diff_head
          _ => memory_diff_line
        }
        let with_top = if e.is_first { base.then(tool_diff_row_top) } else { base }
        if e.is_last { with_top.then(tool_diff_row_bot) } else { with_top }
      })
      l.box(fn(m) {
        m
        .width(Is(Some(mark_w)))
        .words_runs(
          By(fn() {
            let mk = entry.get().mark
            if mk == "-" {
              [@ui.span(mk, mono=true, color=@sf.theme().p.red)]
            } else if mk == "+" {
              [@ui.span(mk, mono=true, color=@sf.theme().p.green_ink)]
            } else {
              []
            }
          }),
        )
        .words_look(By(fn() { @ui.style_words(tool_mono) }))
        |> ignore
      })
      |> ignore
      l.box(fn(w) {
        let style = fn() {
          match entry.get().mark {
            "@" => tool_mono_head
            " " => tool_mono_muted
            _ => tool_mono
          }
        }
        w
        .grow(Is(1.0))
        .basis(Is(Some(0.0)))
        .min_width(Is(Some(0.0)))
        .words_runs(
          By(fn() {
            let line = entry.get().line
            [@ui.span(if line == "" { " " } else { line }, mono=true, color=@ui.style_ink(style()))]
          }),
        )
        .words_look(By(fn() { @ui.style_words(style()) }))
        |> ignore
      })
      |> ignore
    })
  })
}

///|
/// A row of the workspace's memory made once: its name, an optional recent-change tag after its title, a line under it
/// cut short (or its recent diff block below it), how much is in it at its end; `folds` what follows it where it says so.
fn memory_row_node(
  parent : @view.View,
  title : () -> String,
  sub : () -> String,
  value : () -> String,
  changed? : () -> String,
  diff? : () -> Array[MemoryDiffLine],
  folds? : () -> Bool,
  press : () -> Unit,
) -> Unit {
  match (changed, diff) {
    (Some(ch), Some(df)) =>
      @sf.row_box_node(parent, title, press~, fn(r) {
        r.title(after=fn(a) { @sf.row_tag_node(a, ch) }, after_shown=fn() { ch() != "" }, after_baseline=true)
        r.value(value)
        r.note(sub, cut=true)
        r.below(fn(b) { memory_diff_below_node(b, df) }, open=fn() { if df().length() > 0 { 1.0 } else { 0.0 } })
        match folds {
          Some(open) => r.chevron(kind=ChevronFold(open))
          None => r.chevron()
        }
      })
    (Some(ch), None) =>
      @sf.row_box_node(parent, title, press~, fn(r) {
        r.title(after=fn(a) { @sf.row_tag_node(a, ch) }, after_shown=fn() { ch() != "" }, after_baseline=true)
        r.value(value)
        r.note(sub, cut=true)
        match folds {
          Some(open) => r.chevron(kind=ChevronFold(open))
          None => r.chevron()
        }
      })
    _ =>
      @sf.link_row_node(
        parent,
        title,
        press,
        value~,
        note=sub,
        note_cut=true,
        folds?,
      )
  }
}

///|
/// A memory made up, for what is shown while it is read (memory_body_node in its bones): a few parts of the global
/// memory, a project's skill and two others.
fn memory_sample() -> Json {
  let row = fn(name : Int, line : Int, group : String) -> Json {
    {
      "name": Json::string(@sf.sample_words(name)),
      "line": Json::string(@sf.sample_words(line)),
      "size": Json::string(@sf.sample_words(3)),
      "group": Json::string(group),
    }
  }
  {
    "global": {
      "size": Json::string(@sf.sample_words(3)),
      "sections": Json::array(
        [4, 6, 5].map(fn(n) { Json::object({ "title": Json::string(@sf.sample_words(n)), "note": Json::string(@sf.sample_words(3)) }) }),
      ),
    },
    "skills": [row(6, 18, "project"), row(5, 14, "skill"), row(8, 20, "skill")],
  }
}
