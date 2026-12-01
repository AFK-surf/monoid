// Repo-scoped remote mirror slot pooling (`pool` / `poolSlug` hints, persistent `<room>/slots/<m>.json`
// assignment & pre-mutation launch revocation, managed-ancestor handoff cleanliness check, and idle pool cap).

///|
let pool_idle_max : Int = 2

///|
let pool_extra_idle_ms : Double = 30.0 * 60.0 * 1000.0

///|
let commit_lease_ms : Double = 10.0 * 60.0 * 1000.0

///|
let upload_lease_ms : Double = 30.0 * 60.0 * 1000.0

///|
let prepare_claim_ms : Double = 10.0 * 60.0 * 1000.0

///|
let handoff_scan_budget : Int = 4096

///|
fn is_valid_pool_id(s : String) -> Bool {
  s.length() == 16 && s.iter().all(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))
}

///|
fn is_windows_reserved_name(name : String) -> Bool {
  let base = match name.find(".") {
    Some(i) => name.view(end_offset=i).to_string()
    None => name
  }
  let up = base.to_upper()
  up == "CON" || up == "PRN" || up == "AUX" || up == "NUL" ||
  up == "COM1" || up == "COM2" || up == "COM3" || up == "COM4" || up == "COM5" ||
  up == "COM6" || up == "COM7" || up == "COM8" || up == "COM9" ||
  up == "LPT1" || up == "LPT2" || up == "LPT3" || up == "LPT4" || up == "LPT5" ||
  up == "LPT6" || up == "LPT7" || up == "LPT8" || up == "LPT9"
}

///|
fn sanitize_pool_slug(raw : String) -> String {
  let sb = StringBuilder::new()
  let mut last_dash = false
  let mut count = 0
  for c in raw {
    if count >= 32 {
      break
    }
    let ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-'
    if ok {
      sb.write_char(c)
      last_dash = c == '-'
      count += 1
    } else if !last_dash && count > 0 {
      sb.write_char('-')
      last_dash = true
      count += 1
    }
  }
  let mut s = sb.to_string()
  while s.has_prefix(".") || s.has_prefix("-") {
    s = s.view(start_offset=1).to_string()
  }
  while s.has_suffix(".") || s.has_suffix("-") {
    s = s.view(end_offset=s.length() - 1).to_string()
  }
  if s == "" || s == "." || s == ".." || s.contains("..") || is_windows_reserved_name(s) {
    "repo"
  } else {
    s
  }
}

///|
fn pool_slug_from_common_dir(common_dir : String, prefix : String) -> String {
  let parts = common_dir.split("/").flat_map(p => p.split("\\")).map(p => p.to_string()).filter(p => p != "").collect()
  let repo_part = if parts.length() == 0 {
    "repo"
  } else {
    let last = parts[parts.length() - 1]
    if last == ".git" && parts.length() >= 2 {
      parts[parts.length() - 2]
    } else if last.has_suffix(".git") && last.length() > 4 {
      last.view(end_offset=last.length() - 4).to_string()
    } else {
      last
    }
  }
  let prefix_parts = prefix.split("/").flat_map(p => p.split("\\")).map(p => p.to_string()).filter(p => p != "").collect()
  let combined = if prefix_parts.length() > 0 {
    "\{repo_part}-\{prefix_parts[prefix_parts.length() - 1]}"
  } else {
    repo_part
  }
  sanitize_pool_slug(combined)
}

///|
/// Explicitly permitted regenerable dependency/build cache roots across worktree handoff.
/// Never includes configuration directories such as `.cargo` (which can hold `config.toml`).
fn is_handoff_cache_dir(name : String) -> Bool {
  match name {
    "node_modules"
    | "target"
    | "_build"
    | ".build"
    | "DerivedData"
    | ".gradle"
    | ".next"
    | ".nuxt"
    | ".turbo"
    | ".cache"
    | ".venv"
    | "venv"
    | "__pycache__"
    | "Pods"
    | ".dart_tool"
    | "zig-cache"
    | "zig-out"
    | "CMakeFiles"
    | ".vite"
    | ".svelte-kit"
    | ".parcel-cache"
    | ".pytest_cache"
    | ".mypy_cache"
    | ".ruff_cache"
    | ".moon"
    | "build" => true
    _ => name.has_prefix("cmake-build-")
  }
}

///|
fn split_rel_segments(rel : String) -> Array[String] {
  rel.split("/").flat_map(p => p.split("\\")).map(p => p.to_string()).filter(p => p != "").collect()
}

///|
fn first_rel_segment(rel : String) -> String {
  let parts = split_rel_segments(rel)
  if parts.length() == 0 {
    ""
  } else {
    parts[0]
  }
}

///|
fn rel_subpath_in_mirror(rel : String, mirror : String) -> String? {
  let parts = split_rel_segments(rel)
  if parts.length() < 2 || parts[0].to_lower() != mirror.to_lower() {
    return None
  }
  let rest : Array[String] = []
  for i = 1; i < parts.length(); i = i + 1 {
    if parts[i] == "." || parts[i] == ".." {
      return None
    }
    rest.push(parts[i])
  }
  Some(rest.join("/"))
}

///|
/// Source-side Git common-dir pool hint computation: strictly independent of linked worktree checkout folder name.
async fn Actors::compute_pool_hint(self : Actors, dir : String) -> (String, String)? raise {
  guard self.git_out(dir, ["rev-parse", "--is-inside-work-tree", "--show-prefix", "--path-format=absolute", "--git-common-dir"]) is Some(out) else {
    return None
  }
  let lines = out.split("\n").map(s => s.to_string().trim_space().to_string()).collect()
  if lines.length() < 3 || lines[0] != "true" || lines[2] == "" {
    return None
  }
  let mut prefix = lines[1]
  while prefix.has_suffix("/") {
    prefix = prefix.view(end_offset=prefix.length() - 1).to_string()
  }
  if prefix != "" {
    match self.fs("proc.run", {
      "command": jstr("git"),
      "args": [jstr("-C"), jstr(dir), jstr("check-ignore"), jstr("-q"), jstr(".")],
      "env": { "GIT_OPTIONAL_LOCKS": "0" },
      "timeoutMs": jnum(git_ms),
      "code": jbool(true),
    }) {
      { "code": Number(0, ..), .. } => return None
      _ => ()
    }
  }
  let raw_common = lines[2]
  let real_common = match (try self.fs("fs.realpath", { "path": jstr(raw_common) }) catch { _ => Json::null() }) {
    String(p) if p != "" => p
    _ => raw_common
  }
  let pool_id = rhash(Json::array([jstr("git-common"), jstr(real_common), jstr(prefix)])).view(end_offset=16).to_string()
  let slug = pool_slug_from_common_dir(real_common, prefix)
  Some((pool_id, slug))
}

///|
fn Actors::slot_path(self : Actors, room : String, mirror : String) -> String {
  self.rjoin([room, "slots", "\{mirror}.json"])
}

///|
async fn Actors::read_slot(self : Actors, room : String, mirror : String) -> Json? raise {
  let path = self.slot_path(room, mirror)
  self.written(path)
  match self.read_text(path) {
    None => None
    Some(text) =>
      match (try Some(@json.parse(text)) catch { _ => None }) {
        Some(Object(_) as v) => Some(v)
        _ => None
      }
  }
}

///|
async fn Actors::write_slot(self : Actors, room : String, mirror : String, slot : Json) -> Unit raise {
  self.mkdirs(self.rjoin([room, "slots"]))
  self.write_whole(self.slot_path(room, mirror), js_text(slot))
}

///|
fn slot_gen_of(v : Json?) -> Int {
  match v {
    Some(s) => as_i64(field_of(s, "gen")).unwrap_or(0.0).to_int()
    None => 0
  }
}

///|
fn make_slot_json(
  pool : String,
  gen : Int,
  owner_key : String,
  owner_dir : String,
  assigned_at : Double,
  runnable_sync_id : String?,
  runnable_version : Double?,
  synced_at : Double?,
  upload_at : Double?,
) -> Json {
  let m : Map[String, Json] = {
    "pool": jstr(pool),
    "gen": jnum(gen.to_double()),
    "ownerKey": jstr(owner_key),
    "ownerDir": jstr(owner_dir),
    "assignedAt": jnum(assigned_at),
    "runnableSyncId": match runnable_sync_id { Some(s) => jstr(s); None => Json::null() },
    "runnableVersion": match runnable_version { Some(v) => jnum(v); None => Json::null() },
    "syncedAt": match synced_at { Some(t) => jnum(t); None => Json::null() },
    "uploadAt": match upload_at { Some(t) => jnum(t); None => Json::null() },
  }
  Json::object(m)
}

///|
fn job_is_active(job : Json) -> Bool {
  match str_of(job.value("state")) {
    Some("running") | Some("queued") => true
    _ => false
  }
}

///|
/// Unified mirror occupancy check answering whether another task currently holds exclusive write/run/collect
/// ownership (or, when `for_prepare=true`, a recent prepare reservation for a different `dir`).
async fn Actors::slot_busy_reason(
  self : Actors,
  workspace : String,
  room_peer : String,
  session : String,
  mirror : String,
  requester_key : String,
  requester_dir : String,
  now : Double,
  for_prepare? : Bool = false,
) -> String? raise {
  let room = self.room(workspace, room_peer, session)
  let tasks = self.tasks_of(workspace, room_peer, session)
  let tasks_by_key : Map[String, IncomingTask] = {}
  for t in tasks {
    let k = text_of(t.meta, "key")
    tasks_by_key[k] = t
    if k == requester_key || field_of(t.meta, "mirror") != jstr(mirror) {
      continue
    }
    let job = self.rstore("getJob", [jstr(self.job_of_task(t.dir))])
    if job_is_active(job) {
      return Some("task \{k} is running in \{mirror} on this station; wait for it or stop it")
    }
    if !(job is Null) && field_of(t.meta, "safe") is True && !(field_of(t.meta, "collected") is True) {
      return Some("task \{k} is still bringing back its results from \{mirror}; wait for its completion notice")
    }
  }
  // Active fresh sync belonging to another key.
  let syncing = self.rjoin([room, "sync", mirror])
  if self.there(syncing) {
    let st = self.read_json(self.rjoin([syncing, "state.json"])) catch { _ => Json::null() }
    let skey = text_of(st, "key")
    if skey != requester_key && self.syncing_recently(syncing, now) {
      let label = if skey != "" { skey } else { "another task" }
      return Some("task \{label} is syncing \{mirror} on this station; wait for it to finish")
    }
  }
  // Persistent slot lease (commit lease, upload lease, and recent prepare claim).
  match self.read_slot(room, mirror) {
    Some(slot) => {
      let owner_key = text_of(slot, "ownerKey")
      if owner_key != "" && owner_key != requester_key {
        let owner_unstarted = match tasks_by_key.get(owner_key) {
          Some(ot) => self.rstore("getJob", [jstr(self.job_of_task(ot.dir))]) is Null
          None => false
        }
        if owner_unstarted {
          let synced_at = as_i64(field_of(slot, "syncedAt")).unwrap_or(0.0)
          if text_of(slot, "runnableSyncId") != "" && synced_at > 0.0 && now - synced_at < commit_lease_ms {
            return Some("task \{owner_key} has synced \{mirror} and is starting; wait for it")
          }
          let upload_at = as_i64(field_of(slot, "uploadAt")).unwrap_or(0.0)
          if upload_at > 0.0 && now - upload_at < upload_lease_ms {
            return Some("task \{owner_key} has uploaded inputs in \{mirror}; wait for it or clean the mirror")
          }
          if for_prepare {
            let assigned_at = as_i64(field_of(slot, "assignedAt")).unwrap_or(0.0)
            let owner_dir = text_of(slot, "ownerDir")
            if owner_dir != requester_dir && assigned_at > 0.0 && now - assigned_at < prepare_claim_ms {
              return Some("task \{owner_key} recently reserved \{mirror}")
            }
          }
        }
      }
    }
    None => ()
  }
  None
}

///|
/// Whether any mirror in a room holds an active exclusive lease (running/queued job, uncollected safe result,
/// fresh sync, unexpired commit lease, or unexpired upload lease). Used by whole-room eviction (`relieve`/`budget`).
async fn Actors::room_has_exclusive_lease(
  self : Actors,
  workspace : String,
  room_peer : String,
  session : String,
  now : Double,
) -> Bool raise {
  let room = self.room(workspace, room_peer, session)
  let tasks = self.tasks_of(workspace, room_peer, session)
  let tasks_by_key : Map[String, IncomingTask] = {}
  for t in tasks {
    tasks_by_key[text_of(t.meta, "key")] = t
    let job = self.rstore("getJob", [jstr(self.job_of_task(t.dir))])
    if job_is_active(job) ||
      (!(job is Null) && field_of(t.meta, "safe") is True && !(field_of(t.meta, "collected") is True)) {
      return true
    }
  }
  for name in self.readdir_names(self.rjoin([room, "sync"])) {
    if self.syncing_recently(self.rjoin([room, "sync", name]), now) {
      return true
    }
  }
  for file in self.readdir_names(self.rjoin([room, "slots"])) {
    if !file.has_suffix(".json") {
      continue
    }
    let name = file.view(end_offset=file.length() - 5).to_string()
    match self.read_slot(room, name) {
      Some(slot) => {
        let owner_key = text_of(slot, "ownerKey")
        if owner_key == "" {
          continue
        }
        let owner_unstarted = match tasks_by_key.get(owner_key) {
          Some(ot) => self.rstore("getJob", [jstr(self.job_of_task(ot.dir))]) is Null
          None => false
        }
        if !owner_unstarted {
          continue
        }
        let synced_at = as_i64(field_of(slot, "syncedAt")).unwrap_or(0.0)
        if text_of(slot, "runnableSyncId") != "" && synced_at > 0.0 && now - synced_at < commit_lease_ms {
          return true
        }
        let upload_at = as_i64(field_of(slot, "uploadAt")).unwrap_or(0.0)
        if upload_at > 0.0 && now - upload_at < upload_lease_ms {
          return true
        }
      }
      None => ()
    }
  }
  false
}

///|
/// Walks managed ancestor directories of `mirror_root` to verify no unmanaged files/dirs (outside `manifest.files`,
/// `allowed_uploads`, and explicitly whitelisted pure `HANDOFF_CACHE_DIRS` roots) exist on disk, and no old
/// submodule checkout directory remains on disk. Returns `false` conservatively if budget is exceeded or read fails.
async fn Actors::mirror_handoff_clean(
  self : Actors,
  mirror_root : String,
  manifest : Json?,
  allowed_uploads : Map[String, Bool],
) -> Bool raise {
  if !self.there(mirror_root) {
    return true
  }
  for sm in submodules_of_manifest(manifest) {
    match (try self.lstat(self.rjoin([mirror_root, sm])) catch { _ => None }) {
      Some(_) => return false
      None => ()
    }
  }
  let managed_files : Map[String, Bool] = {}
  let managed_dirs : Map[String, Bool] = { "": true }
  let add_managed = (rel : String) => {
    managed_files[rel] = true
    let parts = split_rel_segments(rel)
    let mut cur = ""
    for i = 0; i + 1 < parts.length(); i = i + 1 {
      cur = if cur == "" { parts[i] } else { "\{cur}/\{parts[i]}" }
      managed_dirs[cur] = true
    }
  }
  for path, _ in files_of(manifest) {
    add_managed(path)
  }
  for path, _ in allowed_uploads {
    add_managed(path)
  }
  let queue : Array[String] = [""]
  let mut head = 0
  let mut visited = 0
  while head < queue.length() {
    let dir_rel = queue[head]
    head += 1
    let abs = if dir_rel == "" { mirror_root } else { self.rjoin([mirror_root, dir_rel]) }
    let rows = match (try self.fs("fs.readdir", { "path": jstr(abs), "types": jbool(true) }) catch { _ => Json::null() }) {
      Array(rs) => rs
      _ => return false
    }
    for row in rows {
      guard row is Array([String(name), String(kind), ..]) else { return false }
      visited += 1
      if visited > handoff_scan_budget {
        return false
      }
      let rel = if dir_rel == "" { name } else { "\{dir_rel}/\{name}" }
      if kind == "dir" {
        if is_handoff_cache_dir(name) && !managed_dirs.contains(rel) {
          continue
        }
        if managed_dirs.contains(rel) {
          queue.push(rel)
        } else {
          return false
        }
      } else if !managed_files.contains(rel) {
        return false
      }
    }
  }
  true
}

///|
/// Checks whether an existing directory at `dir_rel` inside `root` contains ONLY managed files that are all
/// scheduled for removal in `remove_set` (with zero unmanaged leftovers), enabling safe `dir/child -> file` transitions.
async fn Actors::dir_all_removed(
  self : Actors,
  root : String,
  dir_rel : String,
  remove_set : Map[String, Bool],
) -> Bool raise {
  let queue : Array[String] = [dir_rel]
  let mut head = 0
  let mut visited = 0
  let mut removed_count = 0
  while head < queue.length() {
    let cur = queue[head]
    head += 1
    let abs = self.rjoin([root, cur])
    let rows = match (try self.fs("fs.readdir", { "path": jstr(abs), "types": jbool(true) }) catch { _ => Json::null() }) {
      Array(rs) => rs
      _ => return false
    }
    for row in rows {
      guard row is Array([String(name), String(kind), ..]) else { return false }
      visited += 1
      if visited > handoff_scan_budget {
        return false
      }
      let rel = "\{cur}/\{name}"
      if kind == "dir" {
        queue.push(rel)
      } else if !remove_set.contains(rel) {
        return false
      } else {
        removed_count += 1
      }
    }
  }
  removed_count > 0
}

///|
/// Collects a task's uploaded relative subpaths inside `mirror` (for recognizing authorized uploads during handoff check).
fn task_uploads_in_mirror(meta : Json, mirror : String) -> Map[String, Bool] {
  let out : Map[String, Bool] = {}
  match field_of(meta, "uploads") {
    Object(u) =>
      for k, _ in u {
        if rel_subpath_in_mirror(k, mirror) is Some(sub) {
          out[sub] = true
        }
      }
    _ => ()
  }
  out
}

///|
/// Selects or allocates a pooled mirror slot for `(workspace, room_peer, session, dir, pool, pool_slug)` during
/// `task.prepare`. Returns `(mirror_name, slot_gen)` where `slot_gen == 0` only when reusing a currently-active
/// same-dir mirror (preserving the active owner's slot generation until it completes).
async fn Actors::select_pool_mirror(
  self : Actors,
  workspace : String,
  room_peer : String,
  session : String,
  dir : String,
  pool : String,
  pool_slug : String,
  key : String,
  now : Double,
) -> (String, Int) raise {
  let room = self.room(workspace, room_peer, session)
  let work = self.rjoin([room, "work"])
  let used_lower : Map[String, Bool] = {}
  let pool_members : Map[String, (String, Json?, Json?)] = {}
  for t in self.tasks_of(workspace, room_peer, session) {
    if field_of(t.meta, "mirror") is String(m) {
      used_lower[m.to_lower()] = true
    }
  }
  for name in self.readdir_names(work) {
    used_lower[name.to_lower()] = true
  }
  let mirrors_dir = self.rjoin([room, "mirrors"])
  for file in self.readdir_names(mirrors_dir) {
    if !file.has_suffix(".json") {
      continue
    }
    let mname = file.view(end_offset=file.length() - 5).to_string()
    used_lower[mname.to_lower()] = true
    match self.read_manifest(self.rjoin([mirrors_dir, file])) {
      Some(m) => {
        let nm = if text_of(m, "name") != "" { text_of(m, "name") } else { mname }
        used_lower[nm.to_lower()] = true
        if text_of(m, "pool") == pool {
          let slot = self.read_slot(room, nm)
          pool_members[nm] = (text_of(m, "dir"), Some(m), slot)
        }
      }
      None => ()
    }
  }
  let slots_dir = self.rjoin([room, "slots"])
  for file in self.readdir_names(slots_dir) {
    if !file.has_suffix(".json") {
      continue
    }
    let sname = file.view(end_offset=file.length() - 5).to_string()
    used_lower[sname.to_lower()] = true
    match self.read_slot(room, sname) {
      Some(s) if text_of(s, "pool") == pool =>
        if !pool_members.contains(sname) {
          let m = self.read_manifest(self.rjoin([mirrors_dir, "\{sname}.json"]))
          let mdir = match m {
            Some(mj) if text_of(mj, "dir") != "" => text_of(mj, "dir")
            _ => text_of(s, "ownerDir")
          }
          pool_members[sname] = (mdir, m, Some(s))
        }
      _ => ()
    }
  }
  // Priority 1: same-dir affinity within this pool (respecting any active cross-dir prepare claim).
  for name, info in pool_members {
    let (mdir, _, slot) = info
    if mdir == dir {
      if self.slot_busy_reason(workspace, room_peer, session, name, key, dir, now, for_prepare=true) is None {
        let gen = slot_gen_of(slot) + 1
        self.write_slot(room, name, make_slot_json(pool, gen, key, dir, now, None, None, None, None))
        return (name, gen)
      }
      let slot_owner_dir = match slot { Some(s) => text_of(s, "ownerDir"); None => "" }
      if slot_owner_dir == "" || slot_owner_dir == dir {
        return (name, 0)
      }
    }
  }
  // Priority 2: cleanest idle MRU slot in this pool from another dir.
  let used_record = self.read_json(self.rjoin([room, "mirrors-used.json"])) catch { _ => Json::object({}) }
  let mut best_name : String? = None
  let mut best_used : Double = -1.0
  let mut best_slot : Json? = None
  for name, info in pool_members {
    let (_, manifest, slot) = info
    if self.slot_busy_reason(workspace, room_peer, session, name, key, dir, now, for_prepare=true) is Some(_) {
      continue
    }
    if !self.mirror_handoff_clean(self.rjoin([work, name]), manifest, {}) {
      continue
    }
    let u0 = as_i64(field_of(used_record, name)).unwrap_or(0.0)
    let u1 = match slot {
      Some(s) => {
        let sa = as_i64(field_of(s, "syncedAt")).unwrap_or(0.0)
        let aa = as_i64(field_of(s, "assignedAt")).unwrap_or(0.0)
        if sa > aa { sa } else { aa }
      }
      None => 0.0
    }
    let last_used = if u0 > u1 { u0 } else { u1 }
    if best_name is None || last_used > best_used {
      best_name = Some(name)
      best_used = last_used
      best_slot = slot
    }
  }
  if best_name is Some(chosen) {
    let gen = slot_gen_of(best_slot) + 1
    self.write_slot(room, chosen, make_slot_json(pool, gen, key, dir, now, None, None, None, None))
    return (chosen, gen)
  }
  // Priority 3: allocate a fresh slot name safely.
  let our_pool_lower : Map[String, Bool] = {}
  for name, _ in pool_members {
    our_pool_lower[name.to_lower()] = true
  }
  let slug = sanitize_pool_slug(pool_slug)
  let base = if !used_lower.contains(slug.to_lower()) || our_pool_lower.contains(slug.to_lower()) {
    slug
  } else {
    "\{slug}-\{pool.view(end_offset=6)}"
  }
  let mut cand = base
  if used_lower.contains(cand.to_lower()) {
    let mut n = 2
    while true {
      let next = "\{base}-s\{n}"
      if !used_lower.contains(next.to_lower()) {
        cand = next
        break
      }
      n += 1
    }
  }
  ignore(self.file_path(work, cand, true))
  self.write_slot(room, cand, make_slot_json(pool, 1, key, dir, now, None, None, None, None))
  (cand, 1)
}

///|
/// Drops excess idle pooled slots per `(room, pool)` beyond `pool_idle_max` (keeping MRU) once idle past
/// `pool_extra_idle_ms`.
async fn Actors::sweep_pool_idle_cap(
  self : Actors,
  workspace : String,
  peer : String,
  session : String,
  mirrors : Array[MirrorUse],
  now : Double,
) -> Unit raise {
  let room = self.room(workspace, peer, session)
  let by_pool : Map[String, Array[MirrorUse]] = {}
  for m in mirrors {
    if m.busy {
      continue
    }
    let pool = match self.read_manifest(self.rjoin([room, "mirrors", "\{m.name}.json"])) {
      Some(mj) => text_of(mj, "pool")
      None => match self.read_slot(room, m.name) {
        Some(sj) => text_of(sj, "pool")
        None => ""
      }
    }
    if pool == "" {
      continue
    }
    match by_pool.get(pool) {
      Some(arr) => arr.push(m)
      None => by_pool[pool] = [m]
    }
  }
  for _, arr in by_pool {
    if arr.length() <= pool_idle_max {
      continue
    }
    arr.sort_by((a, b) => b.used.compare(a.used))
    for i = pool_idle_max; i < arr.length(); i = i + 1 {
      let m = arr[i]
      if now - m.used >= pool_extra_idle_ms {
        ignore(self.drop_mirror(workspace, peer, session, m.name, "pool idle cap"))
      }
    }
  }
}
