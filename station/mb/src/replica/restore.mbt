// A lost station's conversations taken back (station/test/reference/replica-restore.ts `takeBack`): the copy brought
// into <data>/restore/ folded on disk and put into this station's database before its store opens, its files put where
// its rows say, that this station took the lost one's place (`formerly.json`) and what came of it (`restored.json`).

///|
priv suberror NotEmpty

///|
/// Its words where it is said (`to_string`, a notice, a log): not its type's name (`station/<package>.<Type>`).
impl Show for NotEmpty with output(self, logger) {
  match self {
    NotEmpty => logger.write_string(not_empty_words)
  }
}

///|
priv suberror FilesPending {
  FilesPending(Int, String)
}

///|
/// Its words as they are where it is said (`to_string`), not its type's name.
impl Show for FilesPending with output(self, logger) {
  match self {
    FilesPending(_, m) => logger.write_string(m)
  }
}

///|
let not_empty_words : String = "this station has chats of its own: a copy is taken back only into a new one"

///|
/// A head read back (`asHead`), none where it is none or of a newer format.
fn as_head(v : JValue) -> JValue? {
  guard v is Obj(_) else { return None }
  guard get(v, "v") is Some(Num(ver)) && ver <= version.to_double() else { return None }
  guard get(v, "origin") is Some(Str(_)) && get(v, "workspace") is Some(Str(_)) else { return None }
  guard get(v, "gen") is Some(Str(g)) && gen_ok(@jsjson.sanitize_str(g)) else { return None }
  guard get(v, "to") is Some(Num(to)) && to == @math.floor(to) && to.abs() <= 9007199254740991.0 else { return None }
  guard get(v, "batches") is Some(Arr(bs)) && bs.iter().all(b => b is Str(u) && batch_span(@jsjson.sanitize_str(u)) is Some(_)) else {
    return None
  }
  guard get(v, "files") is Some(Obj(fs)) && fs.iter().all(e => hash_ok(@jsjson.sanitize_str(e.0))) else { return None }
  match get(v, "transcriptFiles") {
    None => ()
    Some(Obj(tfs)) =>
      if !tfs.iter().all(e => hash_ok(@jsjson.sanitize_str(e.0))) {
        return None
      }
    Some(_) => return None
  }
  match get(v, "transcriptManifest") {
    None => ()
    Some(Str(m)) => if !hash_ok(@jsjson.sanitize_str(m)) { return None }
    Some(_) => return None
  }
  guard get(v, "runs") is Some(Arr(_)) else { return None }
  Some(v)
}

///|
fn gen_ok(g : String) -> Bool {
  // /^[0-9a-z]{1,16}-[0-9a-f]{8}$/
  guard g.find("-") is Some(dash) else { return false }
  if dash < 1 || dash > 16 || g.length() != dash + 9 {
    return false
  }
  for i in 0..<g.length() {
    let c = g.unsafe_charcode_at(i)
    let digit = c >= 0x30 && c <= 0x39
    let ok = if i < dash {
      digit || (c >= 0x61 && c <= 0x7a)
    } else if i == dash {
      true
    } else {
      digit || (c >= 0x61 && c <= 0x66)
    }
    if !ok {
      return false
    }
  }
  true
}

///|
fn hash_ok(h : String) -> Bool {
  h.length() == 64 && h.iter().all(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))
}

///|
/// `path` as it is on this station: under `to` where it was under `from` (`moved`).
pub fn moved(files : Files, path : String, from : String, to : String) -> String {
  if from == "" || from == to {
    return path
  }
  let f = if from.has_suffix("/") || from.has_suffix("\\") {
    from.view(end_offset=from.length() - 1).to_string()
  } else {
    from
  }
  if path == f {
    return to
  }
  let back = path.has_prefix(f + "\\")
  if !back && !path.has_prefix(f + "/") {
    return path
  }
  let raw = path.view(start_offset=f.length() + 1).to_string()
  let rest = if back || from.contains("\\") { raw.replace_all(old="\\", new="/") } else { raw }
  files.join([to, rest])
}

///|
/// A row as this station keeps it: its paths moved, a session at rest (`shaped`).
fn shaped(files : Files, table : String, row : JValue, from : String, to : String) -> JValue {
  let mut out = row
  if table == "sessions" {
    if text_of(get(out, "workspace")) is Some(w) {
      out = set(out, "workspace", str(moved(files, w, from, to)))
    }
    if text_of(get(out, "cwd")) is Some(c) {
      out = set(out, "cwd", str(moved(files, c, from, to)))
    }
    out = set(out, "running", Num(0.0))
  }
  if (table == "entries" || table == "letters") && text_of(get(out, "attachments")) is Some(a) && a != "" {
    match (try { Some(@jsjson.parse(a)) } catch { _ => None }) {
      Some(Arr(list)) => {
        let moved_list = list.map(x => match get(x, "path") {
          Some(Str(p)) => set(x, "path", str(moved(files, @jsjson.sanitize_str(p), from, to)))
          _ => x
        })
        out = set(out, "attachments", str(stringify(Arr(moved_list))))
      }
      _ => ()
    }
  }
  out
}

///|
fn read_json(files : Files, path : String) -> JValue raise {
  guard files.read(path) is Some(text) else { fail("ENOENT: no such file or directory, open '\{path}'") }
  @jsjson.parse(text)
}

///|
/// What the generation in `dir` says put into the database at `db` (`build`): (rows by table, files placed, missing).
/// `merge`: beside this station's own chats (a station retired into it).
/// `connects`: how the ids of that station's connects go here; `ws`: what its sessions' `ws` is here, where said.
async fn build(host : @host.Host, files : Files, db_path : String, dir : String, from_files : String, data_dir : String, now : Double, merge : Bool, connects : JValue, ws : JValue?) -> (JValue, Int, Int) {
  guard as_head(read_json(files, files.join([dir, "head.json"]))) is Some(head) else {
    fail("no copy here, or one of a newer station's")
  }
  let head_tr_files : Set[String] = Set([])
  if get(head, "transcriptFiles") is Some(Obj(tfs)) {
    for e in tfs {
      head_tr_files.add(@jsjson.sanitize_str(e.0))
    }
  }
  if text_of(get(head, "transcriptManifest")) is Some(root_hash) {
    let entries = verify_manifest_dir(host, files, from_files, root_hash)
    for e in entries {
      head_tr_files.add(e.0)
    }
  }
  let origin = text_of(get(head, "origin")).unwrap_or("")
  let gen = text_of(get(head, "gen")).unwrap_or("")
  let head_dir = text_of(get(head, "dataDir")).unwrap_or("")
  let head_files : Set[String] = Set([])
  if get(head, "files") is Some(Obj(fs)) {
    for e in fs {
      head_files.add(@jsjson.sanitize_str(e.0))
    }
  }
  let d = @sql.Db::attach(host, db_path, wait=30000)
  let mut rows : JValue = Obj([])
  let mut stripped_missing = 0
  let body = async fn() {
    d.exec("CREATE TABLE IF NOT EXISTS replica_restored (origin TEXT NOT NULL, gen TEXT NOT NULL, at INTEGER NOT NULL, rows TEXT NOT NULL, PRIMARY KEY (origin, gen))")
    match d.all("SELECT rows FROM replica_restored WHERE origin = ? AND gen = ?", [s(origin), s(gen)]) {
      [done, ..] => rows = @jsjson.parse(field_text(done, "rows"))
      _ => {
        d.exec("BEGIN IMMEDIATE")
        let put = () => {
          let has = (t : String) => d.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [s(t)]).length() > 0
          if !has("threads") || !has("sessions") {
            fail("this station's database is not made yet")
          }
          let empty = d.all("SELECT 1 FROM threads LIMIT 1", []).length() == 0 && d.all("SELECT 1 FROM sessions LIMIT 1", []).length() == 0
          if !empty && !merge {
            raise NotEmpty
          }
          let merging = !empty
          let ids : Map[Double, Double] = Map([])
          let followed : Map[Double, Bool] = Map([])
          let put_rows : Map[String, Double] = Map([])
          let columns : Map[String, Array[String]] = Map([])
          let columns_of = (table : String) => match columns.get(table) {
            Some(c) => c
            None => {
              let c = d.all("SELECT name FROM pragma_table_info('\{table}')", []).map(r => field_text(r, "name"))
              columns[table] = c
              c
            }
          }
          d.exec(
            "CREATE TEMP TABLE restore_files (path TEXT PRIMARY KEY, hash TEXT NOT NULL) WITHOUT ROWID;" +
            "CREATE TEMP TABLE imported_rows (tbl TEXT NOT NULL, rid INTEGER NOT NULL, PRIMARY KEY (tbl, rid)) WITHOUT ROWID;" +
            "CREATE TEMP TABLE imported_sessions (key TEXT PRIMARY KEY) WITHOUT ROWID;" +
            "CREATE TEMP TABLE imported_runtime_sessions (session_key TEXT NOT NULL, id TEXT NOT NULL, runtime TEXT NOT NULL, profile TEXT NOT NULL, PRIMARY KEY (session_key, id)) WITHOUT ROWID;" +
            "CREATE TEMP TABLE existing_sessions (key TEXT PRIMARY KEY) WITHOUT ROWID;" +
            "CREATE TEMP TABLE existing_runtime_ids (rt TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (rt, id)) WITHOUT ROWID;" +
            "CREATE TEMP TABLE restore_transcripts (path TEXT PRIMARY KEY, room TEXT, mode INTEGER NOT NULL, chunks_json TEXT NOT NULL) WITHOUT ROWID;",
          )
          if merging {
            d.exec(
              "INSERT OR IGNORE INTO temp.existing_sessions SELECT key FROM sessions;" +
              "INSERT OR IGNORE INTO temp.existing_runtime_ids SELECT lower(COALESCE(runtime, '')), lower(runtime_session_id) FROM sessions WHERE runtime_session_id IS NOT NULL AND runtime_session_id <> '';",
            )
            if has("runtime_sessions") {
              d.exec("INSERT OR IGNORE INTO temp.existing_runtime_ids SELECT lower(COALESCE(rs.runtime, s.runtime, '')), lower(rs.id) FROM runtime_sessions rs LEFT JOIN sessions s ON s.key = rs.session_key WHERE rs.id IS NOT NULL AND rs.id <> ''")
            }
          }
          let work = "\{db_path}.restore-fold"
          files.remove(work)
          let folded = Folded::new(host, work)
          let fold = () => {
            for b in strings_of(get(head, "batches")) {
              for line in batch_lines(files, files.join([dir, "log", b])) {
                folded.apply(line)
              }
            }
            folded.records(line => {
              let rec = @jsjson.parse(line)
              if get(rec, "r") is Some(r) {
                let table = text_of(Some(r)).unwrap_or("")
                if !has(table) {
                  return
                }
                let mut row = shaped(files, table, get(rec, "row").unwrap_or(Obj([])), head_dir, data_dir)
                // (the station's own chats, as a copy from before the rename names them)
                if table == "threads" && text_of(get(row, "surface")) is Some(s) && former_own_names.contains(s) {
                  row = set(row, "surface", str(stillfail_surface))
                }
                if (table == "sessions" || table == "thread_sessions") && text_of(get(row, "connect")) is Some(c) && former_own_names.contains(c) {
                  row = set(row, "connect", str(stillfail_connect))
                }
                if (table == "sessions" || table == "thread_sessions") && text_of(get(row, "connect")) is Some(c) && get(connects, c) is Some(Str(there)) {
                  row = set(row, "connect", Str(there))
                }
                if table == "sessions" && merge {
                  match ws {
                    Some(w) => row = set(row, "ws", w)
                    None => ()
                  }
                }
                if merging {
                  if table == "threads" {
                    let was = num(get(row, "id"))
                    match d.all("SELECT id FROM threads WHERE surface = ? AND channel = ? AND thread_ts = ?", [param(get(row, "surface")), param(get(row, "channel")), param(get(row, "thread_ts"))]) {
                      [here, ..] =>
                        if text_of(get(row, "surface")) != Some(stillfail_surface) {
                          ids[was] = field_num(here, "id")
                          followed[was] = true
                          return
                        } else {
                          let mut ts = bumped_ts(text_of(get(row, "thread_ts")).unwrap_or(""))
                          while d.all("SELECT 1 FROM threads WHERE surface = ? AND channel = ? AND thread_ts = ?", [param(get(row, "surface")), param(get(row, "channel")), s(ts)]).length() > 0 {
                            ts = bumped_ts(ts)
                          }
                          row = set(row, "thread_ts", str(ts))
                        }
                      _ => ()
                    }
                    row = without(row, "id")
                  }
                  match lookup(thread_columns, table) {
                    Some(column) =>
                      if get(row, column) is Some(Num(was)) {
                        let id = ids.get(was)
                        let shared = followed.contains(was)
                        if table == "turns" {
                          match id {
                            Some(i) if !shared => row = set(row, "about_thread", Num(i))
                            _ => {
                              row = set(row, "about_thread", Null)
                              row = set(row, "about_n", Null)
                            }
                          }
                        } else {
                          match id {
                            Some(i) if !(own_log.contains(table) && shared) => row = set(row, column, Num(i))
                            _ => return
                          }
                        }
                      }
                    None => ()
                  }
                }
                let have = columns_of(table)
                let cols = keys_of(row).filter(c => have.contains(c))
                let changed = d.run("INSERT\{if merging { " OR IGNORE" } else { "" }} INTO \{table} (\{cols.join(", ")}) VALUES (\{cols.map(_ => "?").join(", ")})", cols.map(c => param(get(row, c))))
                if changed > 0 && (table == "entries" || table == "letters") {
                  ignore(d.run("INSERT OR IGNORE INTO temp.imported_rows (tbl, rid) VALUES (?, last_insert_rowid())", [s(table)]))
                }
                if changed > 0 && table == "sessions" {
                  let sk = text_of(get(row, "key")).unwrap_or("")
                  if sk != "" {
                    ignore(d.run("INSERT OR IGNORE INTO temp.imported_sessions (key) VALUES (?)", [s(sk)]))
                  }
                }
                if changed > 0 && table == "runtime_sessions" {
                  let sk = text_of(get(row, "session_key")).unwrap_or("")
                  let rid = text_of(get(row, "id")).unwrap_or("")
                  let rt = text_of(get(row, "runtime")).unwrap_or("")
                  let prof = text_of(get(row, "profile")).unwrap_or("")
                  if sk != "" && rid != "" {
                    ignore(d.run("INSERT OR IGNORE INTO temp.imported_runtime_sessions (session_key, id, runtime, profile) VALUES (?, ?, ?, ?)", [s(sk), s(rid), s(rt), s(prof)]))
                  }
                }
                if merging {
                  put_rows[table] = put_rows.get(table).unwrap_or(0.0) + changed.to_double()
                  if table == "threads" {
                    match d.all("SELECT last_insert_rowid() AS id", []) {
                      [r, ..] => ids[num(get(get(rec, "row").unwrap_or(Obj([])), "id"))] = field_num(r, "id")
                      _ => ()
                    }
                  }
                }
              } else if get(rec, "file") is Some(f) {
                let h = text_of(Some(f)).unwrap_or("")
                if !hash_ok(h) {
                  fail("invalid file hash in restore batch: \{h}")
                }
                if !head_files.contains(h) {
                  fail("restore batch file hash not listed in head.files: \{h}")
                }
                let path = text_of(get(rec, "path")).unwrap_or("")
                ignore(d.run("INSERT OR REPLACE INTO restore_files (path, hash) VALUES (?, ?)", [s(moved(files, path, head_dir, data_dir)), s(h)]))
              } else if get(rec, "tr") is Some(tr_path) {
                let path = text_of(Some(tr_path)).unwrap_or("")
                let room = param(get(rec, "room"))
                let mode = num(get(rec, "mode"))
                let chunks_json = stringify(get(rec, "chunks").unwrap_or(Arr([])))
                ignore(
                  d.run("INSERT OR REPLACE INTO restore_transcripts (path, room, mode, chunks_json) VALUES (?, ?, ?, ?)", [
                    s(path),
                    room,
                    Json::number(mode),
                    s(chunks_json),
                  ]),
                )
              }
            })
          }
          fold() catch {
            e => {
              folded.close()
              files.remove(work) catch {
                _ => ()
              }
              raise e
            }
          }
          folded.close()
          files.remove(work)
          if merging {
            let settled : Array[Double] = []
            for _, tid in ids {
              if !settled.contains(tid) {
                settled.push(tid)
                ignore(@sql.settle_conversation_in_tx(d, Json::number(tid), Json::number(now)))
              }
            }
          }
          let counted : Array[(String, JValue)] = []
          for table in restore_order {
            if has(table) {
              let n = if merging {
                put_rows.get(table).unwrap_or(0.0)
              } else {
                match d.all("SELECT COUNT(*) AS n FROM \{table}", []) {
                  [r, ..] => field_num(r, "n")
                  _ => 0.0
                }
              }
              counted.push((table, Num(n)))
            }
          }
          rows = Obj(counted)
          ignore(d.run("INSERT INTO replica_restored (origin, gen, at, rows) VALUES (?, ?, ?, ?)", [s(origin), s(gen), Json::number(now), s(stringify(rows))]))
          d.exec("CREATE TABLE IF NOT EXISTS replica_restore_files (path TEXT PRIMARY KEY, hash TEXT NOT NULL) WITHOUT ROWID")
          for ctable in ["entries", "letters"] {
            let mut cafter = 0.0
            while true {
              let check_sql = if merging {
                "SELECT t.rowid AS r, t.thread, t.attachments FROM \{ctable} t JOIN temp.imported_rows ir ON ir.tbl = '\{ctable}' AND ir.rid = t.rowid WHERE t.rowid > ? AND t.attachments IS NOT NULL AND t.attachments <> '[]' ORDER BY t.rowid LIMIT 500"
              } else {
                "SELECT rowid AS r, thread, attachments FROM \{ctable} WHERE rowid > ? AND attachments IS NOT NULL AND attachments <> '[]' ORDER BY rowid LIMIT 500"
              }
              let crows = d.all(check_sql, [Json::number(cafter)])
              for crow in crows {
                let cpaths = attached_paths(row_of(crow))
                if cpaths.length() == 0 {
                  continue
                }
                let row_r = field_num(crow, "r")
                let tid = field_num(crow, "thread")
                let s_sql = if merging {
                  "SELECT s.key, s.workspace FROM thread_sessions ts JOIN sessions s ON s.key = ts.session WHERE ts.thread = ? AND s.key NOT IN (SELECT key FROM temp.existing_sessions)"
                } else {
                  "SELECT s.key, s.workspace FROM thread_sessions ts JOIN sessions s ON s.key = ts.session WHERE ts.thread = ?"
                }
                let s_rows = d.all(s_sql, [Json::number(tid)])
                let allowed_rooms : Array[String] = []
                let mut has_external_ws = false
                for sr in s_rows {
                  let skey = field_text(sr, "key")
                  let sws = field_text(sr, "workspace")
                  if files.session_room_dir_of(data_dir, skey) is Some(r) {
                    allowed_rooms.push(r)
                  }
                  if sws != "" {
                    match files.session_room_of_path(data_dir, sws) {
                      Some(ws_room) => if files.base_of(ws_room) == skey { allowed_rooms.push(ws_room) }
                      None => has_external_ws = true
                    }
                  }
                }
                let strip_set : Set[String] = Set::new()
                for cpath in cpaths {
                  if has_nul(cpath) {
                    fail("unsafe restored attachment path containing NUL")
                  }
                  let f_rows = d.all("SELECT hash FROM temp.restore_files WHERE path = ?", [s(cpath)])
                  let f_hash : String? = if f_rows.length() > 0 { Some(field_text(f_rows[0], "hash")) } else { None }
                  let f_hit = f_hash is Some(_)
                  let shape_res : Result[String, Error] = try Ok(files.valid_restore_attachment_shape(data_dir, cpath)) catch { e => Err(e) }
                  match shape_res {
                    Ok(shaped_path) =>
                      // Always enforce internal room boundary; when allowed_rooms is empty, fail closed
                      // by stripping local path + counting missing (never allow writing into an unowned room).
                      if allowed_rooms.length() == 0 {
                        strip_set.add(cpath)
                        if f_hit {
                          stripped_missing += 1
                        }
                      } else {
                        let mut matched_room = false
                        if files.session_room_of_path(data_dir, shaped_path) is Some(ar) {
                          for r in allowed_rooms {
                            if files.key(r) == files.key(ar) {
                              matched_room = true
                              break
                            }
                          }
                        }
                        if !matched_room {
                          // Consistent with all other unauthorized-attachment branches: strip local path & count missing without bricking restore.
                          strip_set.add(cpath)
                          if f_hit {
                            stripped_missing += 1
                          }
                        } else if f_hash is Some(h) {
                          ignore(d.run("INSERT OR REPLACE INTO replica_restore_files (path, hash) VALUES (?, ?)", [s(cpath), s(h)]))
                        }
                      }
                    Err(e) => {
                      if files.session_room_of_path(data_dir, cpath) is Some(_) {
                        raise e
                      }
                      if f_hit && !has_external_ws && !files.is_legacy_data_uploads(data_dir, cpath) {
                        raise e
                      }
                      // Strip untrusted/external/legacy local attachment path before commit so subsequent export can never read it.
                      strip_set.add(cpath)
                      if f_hit {
                        stripped_missing += 1
                      }
                    }
                  }
                }
                if strip_set.length() > 0 {
                  if strip_untrusted_attachment_paths(field_text(crow, "attachments"), strip_set) is Some(cleaned) {
                    ignore(d.run("UPDATE \{ctable} SET attachments = ? WHERE rowid = ?", [s(cleaned), Json::number(row_r)]))
                  }
                }
              }
              if crows.length() < 500 {
                break
              }
              cafter = field_num(crows[crows.length() - 1], "r")
            }
          }
          let allowed_tr = collect_restore_tr_allowlist(files, d, data_dir, merging, true, None)
          d.exec("CREATE TABLE IF NOT EXISTS replica_restore_transcripts (path TEXT PRIMARY KEY, room TEXT, mode INTEGER NOT NULL, chunks_json TEXT NOT NULL) WITHOUT ROWID")
          let mut tr_after = ""
          while true {
            let tr_batch = d.all("SELECT path, room, mode, chunks_json FROM temp.restore_transcripts WHERE path > ? ORDER BY path LIMIT 500", [s(tr_after)])
            for tr_row in tr_batch {
              let orig_p = field_text(tr_row, "path")
              tr_after = orig_p
              let room_opt : String? = match tr_row.get("room") {
                Some(String(r)) if r != "" => Some(moved(files, r, head_dir, data_dir))
                _ => None
              }
              let dest = carried_to(files, orig_p, head_dir, data_dir, room_opt)
              if files.is_transcript_path(data_dir, dest) && files.transcript_path_allowed(data_dir, dest, allowed_tr) {
                let room_p : Json = match tr_row.get("room") {
                  Some(String(r)) => s(r)
                  _ => Json::null()
                }
                ignore(
                  d.run("INSERT OR REPLACE INTO replica_restore_transcripts (path, room, mode, chunks_json) VALUES (?, ?, ?, ?)", [
                    s(orig_p),
                    room_p,
                    Json::number(field_num(tr_row, "mode")),
                    s(field_text(tr_row, "chunks_json")),
                  ]),
                )
              } else {
                stripped_missing += 1
              }
            }
            if tr_batch.length() < 500 {
              break
            }
          }
          d.exec("CREATE TABLE IF NOT EXISTS replica_restore_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID; INSERT OR REPLACE INTO replica_restore_meta (k, v) VALUES ('auth_v', '2');")
          d.exec("COMMIT")
        }
        put() catch {
          e => {
            d.exec("ROLLBACK") catch {
              _ => ()
            }
            raise e
          }
        }
      }
    }
    // The files the rows still name, where they say, a page of rows at a time.
    d.exec("CREATE TABLE IF NOT EXISTS replica_restore_files (path TEXT PRIMARY KEY, hash TEXT NOT NULL) WITHOUT ROWID")
    d.exec("CREATE TABLE IF NOT EXISTS replica_restore_transcripts (path TEXT PRIMARY KEY, room TEXT, mode INTEGER NOT NULL, chunks_json TEXT NOT NULL) WITHOUT ROWID")
    d.exec("CREATE TABLE IF NOT EXISTS replica_restore_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID")
    // Upgrade replay guard: if pending restore tables were written by an older version (missing `auth_v = '2'`),
    // re-filter both `replica_restore_files` and `replica_restore_transcripts` against authorized rooms/sessions first.
    let auth_v_ok = match d.all("SELECT v FROM replica_restore_meta WHERE k = 'auth_v'", []) {
      [r, ..] => field_text(r, "v") == "2"
      _ => false
    }
    if !auth_v_ok {
      stripped_missing += refilter_legacy_pending_restore(files, d, head_dir, data_dir)
      d.exec("INSERT OR REPLACE INTO replica_restore_meta (k, v) VALUES ('auth_v', '2')")
    }
    let mut placed = 0
    let mut missing = stripped_missing
    let named_files = match d.all("SELECT COUNT(*) AS n FROM replica_restore_files", []) {
      [r, ..] => field_num(r, "n").to_int()
      _ => 0
    }
    let named_tr = match d.all("SELECT COUNT(*) AS n FROM replica_restore_transcripts", []) {
      [r, ..] => field_num(r, "n").to_int()
      _ => 0
    }
    let named = named_files + named_tr
    let place = async fn() {
      // Single authorized ledger: only attachments approved & inserted into `replica_restore_files`
      // from `temp.imported_rows` during the pre-commit transaction are ever placed.
      let mut after_file = ""
      while true {
        let f_rows = d.all("SELECT path, hash FROM replica_restore_files WHERE path > ? ORDER BY path LIMIT 500", [s(after_file)])
        for f in f_rows {
          let path = field_text(f, "path")
          let hash = field_text(f, "hash")
          after_file = path
          let safe_path = files.safe_restore_attachment(data_dir, path)
          if !hash_ok(hash) || !head_files.contains(hash) {
            fail("unsafe restored file hash: \{hash}")
          }
          match files.lstat(safe_path) {
            Some(("file", _, _, _)) => {
              match files.hash(safe_path) {
                Some(existing_hash) if existing_hash == hash => placed += 1
                _ => missing += 1
              }
              continue
            }
            Some(_) => fail("unsafe restored attachment destination is not a regular file: \{safe_path}")
            None => ()
          }
          let from = match files.safe_blob(from_files, hash) {
            Some(b) => b
            None => {
              missing += 1
              continue
            }
          }
          files.mkdir(files.dirname(safe_path))
          let tmp = "\{safe_path}.\{files.random(6)}.restoring"
          if files.lstat(tmp) is Some(_) {
            fail("refusing to overwrite existing temp file: \{tmp}")
          }
          let pub_rc = try {
            files.copy(from, tmp)
            // Astra P1-5: Verify SHA-256 on the actual copied temp file (no TOCTOU), then publish without overwriting.
            if files.hash(tmp) != Some(hash) {
              files.remove(tmp) catch { _ => () }
              missing += 1
              continue
            }
            publish_excl_ffi(c_path(tmp), c_path(safe_path))
          } catch {
            e => {
              files.remove(tmp) catch { _ => () }
              raise e
            }
          }
          if pub_rc == 0 {
            placed += 1
          } else if pub_rc == 1 {
            files.remove(tmp) catch { _ => () }
            if files.lstat(safe_path) is Some(("file", _, _, _)) && files.hash(safe_path) == Some(hash) {
              placed += 1
            } else {
              missing += 1
            }
          } else {
            files.remove(tmp) catch { _ => () }
            fail("cannot publish restored attachment without overwrite: \{safe_path}")
          }
        }
        if f_rows.length() < 500 {
          break
        }
      }
      // Transcript files: remap path via carried_to, enforce whitelist, read each compressed chunk ONCE into memory,
      // verify SHA-256 on those exact in-memory bytes, and decompress those exact bytes in memory (Astra P1-5).
      let hex_nibble = fn(c : Int) -> Int {
        if c >= 48 && c <= 57 { c - 48 }
        else if c >= 97 && c <= 102 { c - 87 }
        else if c >= 65 && c <= 70 { c - 55 }
        else { -1 }
      }
      let hex_to_bytes = fn(hex : String) -> Bytes? {
        let len = hex.length()
        if (len & 1) != 0 { return None }
        let out = FixedArray::make(len / 2, b'\x00')
        for i = 0; i < len / 2; i = i + 1 {
          let hi = hex_nibble(hex.unsafe_get(i * 2).to_int())
          let lo = hex_nibble(hex.unsafe_get(i * 2 + 1).to_int())
          if hi < 0 || lo < 0 { return None }
          out[i] = ((hi << 4) | lo).to_byte()
        }
        Some(Bytes::from_array(out))
      }
      let materialize_tr = async fn(chunks : Array[String], tmp : String, mode : Int) -> Bool {
        let fd = open_excl_ffi(c_path(tmp), mode)
        if fd < 0 {
          fail("cannot exclusively create transcript temp file: \{tmp}")
        }
        let mut closed = false
        let close_fd = fn() {
          if !closed {
            closed = true
            ignore(close_ffi(fd))
          }
        }
        try {
          for ci = 0; ci < chunks.length(); ci = ci + 1 {
            let ch = chunks[ci]
            let ch_path = match files.safe_blob(from_files, ch) {
              Some(b) => b
              None => {
                close_fd()
                return false
              }
            }
            // Bounded read (<= 64 MiB + 1 byte) before hex/hash/unpack (Astra P1-3).
            let raw_hex = match files.call("fs.bytes", { "path": Json::string(ch_path), "length": Json::number(67108865.0) }) {
              String(h) => h
              _ => {
                close_fd()
                return false
              }
            }
            if raw_hex.length() > 134217728 {
              fail("compressed transcript chunk exceeds 64 MiB limit: \{ch}")
            }
            let actual = match files.call("crypto.sha256", { "data": Json::string(raw_hex) }) {
              String(h) => h
              _ => {
                close_fd()
                return false
              }
            }
            if actual != ch {
              close_fd()
              return false
            }
            guard hex_to_bytes(raw_hex) is Some(raw_bytes) else {
              close_fd()
              return false
            }
            let (_, plain_opt) = host.shell("zstd.unpack", { "most": Json::number(67108864.0) }, bytes=raw_bytes)
            guard plain_opt is Some(plain) else { fail("zstd.unpack returned no bytes") }
            if plain.length() > 0 && write_ffi(fd, plain) != 0 {
              fail("cannot write transcript temp file: \{tmp}")
            }
          }
          let sync_rc = fsync_ffi(fd)
          closed = true
          let close_rc = close_ffi(fd)
          if sync_rc != 0 { fail("cannot fsync transcript temp file: \{tmp}") }
          if close_rc != 0 { fail("cannot close transcript temp file: \{tmp}") }
          true
        } catch {
          e => {
            close_fd()
            raise e
          }
        }
      }
      let mut after_path = ""
      while true {
        let tr_rows = d.all("SELECT path, room, mode, chunks_json FROM replica_restore_transcripts WHERE path > ? ORDER BY path LIMIT 500", [s(after_path)])
        for row in tr_rows {
          let orig_path = field_text(row, "path")
          after_path = orig_path
          let room_here : String? = match row.get("room") {
            Some(String(r)) if r != "" => Some(moved(files, r, head_dir, data_dir))
            _ => None
          }
          let dest = carried_to(files, orig_path, head_dir, data_dir, room_here)
          if !files.is_transcript_path(data_dir, dest) {
            continue
          }
          let safe_dest = files.safe_place(data_dir, dest)
          let chunks = strings_of(Some(@jsjson.parse(field_text(row, "chunks_json")) catch { _ => Arr([]) }))
          let mut all_present = true
          for ch in chunks {
            if !hash_ok(ch) {
              fail("unsafe restored transcript chunk hash: \{ch}")
            }
            if !head_tr_files.contains(ch) {
              all_present = false
              break
            }
            if files.safe_blob(from_files, ch) is None {
              all_present = false
              break
            }
          }
          match files.lstat(safe_dest) {
            Some(("file", _, _, _)) => {
              if !all_present {
                missing += 1
                continue
              }
              let stage = files.join([files.dirname(safe_dest), ".sf-tr-\{files.random(6)}"])
              if mkdir_excl_ffi(c_path(stage)) != 0 {
                // Do NOT remove `stage` on EEXIST/failure: we do not own any pre-existing entry there.
                missing += 1
                continue
              }
              let tmp_chk = files.join([stage, "tr"])
              let matched = try {
                let ok_mat = materialize_tr(chunks, tmp_chk, 0o600)
                let eq = if ok_mat {
                  match (files.hash(tmp_chk), files.hash(safe_dest)) {
                    (Some(h1), Some(h2)) => h1 == h2
                    _ => false
                  }
                } else {
                  false
                }
                files.remove(stage, recursive=true) catch { _ => () }
                eq
              } catch {
                _ => {
                  files.remove(stage, recursive=true) catch { _ => () }
                  false
                }
              }
              if matched {
                placed += 1
              } else {
                missing += 1
              }
              continue
            }
            Some(_) => fail("unsafe restored transcript destination is not a regular file: \{safe_dest}")
            None => ()
          }
          if !all_present {
            missing += 1
            continue
          }
          files.mkdir(files.dirname(safe_dest))
          let stage = files.join([files.dirname(safe_dest), ".sf-tr-\{files.random(6)}"])
          if mkdir_excl_ffi(c_path(stage)) != 0 {
            // Do NOT remove `stage` on failure: never delete a pre-existing entry we did not create.
            fail("cannot exclusively create transcript stage dir: \{stage}")
          }
          let tmp = files.join([stage, "tr"])
          try {
            let raw_mode = field_num(row, "mode").to_int()
            let safe_mode = if raw_mode > 0 { (raw_mode & 0o644) | 0o600 } else { 0o644 }
            if !materialize_tr(chunks, tmp, safe_mode) {
              files.remove(stage, recursive=true) catch { _ => () }
              missing += 1
              continue
            }
            let pub_rc = publish_excl_ffi(c_path(tmp), c_path(safe_dest))
            if pub_rc == 0 {
              files.remove(stage, recursive=true) catch { _ => () }
              placed += 1
            } else if pub_rc == 1 {
              let eq = match (files.hash(tmp), files.hash(safe_dest)) {
                (Some(h1), Some(h2)) => h1 == h2
                _ => false
              }
              files.remove(stage, recursive=true) catch { _ => () }
              if eq { placed += 1 } else { missing += 1 }
            } else {
              fail("cannot publish restored transcript without overwrite: \{safe_dest}")
            }
          } catch {
            e => {
              files.remove(stage, recursive=true) catch { _ => () }
              raise e
            }
          }
        }
        if tr_rows.length() < 500 {
          break
        }
      }
    }
    place() catch {
      e => {
        let left = named - placed - missing
        raise FilesPending((if left > 0 { left } else { 0 }), "the chats are in; \{if left > 0 { left } else { 0 }} of their files not placed yet: \{words(e)}")
      }
    }
    d.exec("DELETE FROM replica_restore_files")
    d.exec("DELETE FROM replica_restore_transcripts")
    d.exec("DROP TABLE IF EXISTS replica_restore_meta")
    (rows, placed, missing)
  }
  let result = body() catch {
    e => {
      d.close()
      raise e
    }
  }
  d.close()
  result
}

///|
fn add_restore_tr_entry(
  files : Files,
  data_dir : String,
  allowed_tr : Array[String],
  skey : String,
  sws : String,
  rt : String,
  rid : String,
  prof : String,
) -> Unit {
  if rt == "" || rid == "" || !valid_single_filename(rt) || !valid_single_filename(rid) { return }
  if rt == "claude" {
    let ws_cands : Array[String] = []
    if files.session_room_dir_of(data_dir, skey) is Some(r) { ws_cands.push(files.join([r, "workspace"])) }
    if sws != "" {
      match files.session_room_of_path(data_dir, sws) {
        Some(ws_room) => if files.base_of(ws_room) == skey { ws_cands.push(sws) }
        None => ws_cands.push(sws)
      }
    }
    for w in ws_cands {
      for src in [w, files.real_of(w)] {
        if @locate.claude_project(src) is Some(proj) {
          for base in ["transcripts", "transcripts-old"] {
            let dir_p = files.join([data_dir, base, "claude", proj])
            for name in [rid + ".jsonl", rid + ".jsonl.zst", rid] { allowed_tr.push(files.join([dir_p, name])) }
          }
        }
      }
    }
    return
  }
  let tr_dir = files.join([data_dir, "transcripts", rt])
  allowed_tr.push(files.join([tr_dir, rid + ".jsonl"]))
  allowed_tr.push(files.join([tr_dir, rid + ".jsonl.zst"]))
  if rt == "agy" {
    for p in files.agy_cli_kept_paths(data_dir, prof, rid) { allowed_tr.push(p) }
  } else if rt == "codex" {
    allowed_tr.push(files.join([tr_dir, rid]))
    allowed_tr.push("codex-id:" + rid)
  } else if rt == "grok" || rt == "dsh" {
    allowed_tr.push(rt + "-id:" + rid)
  } else {
    allowed_tr.push(files.join([tr_dir, rid + ".json"]))
    allowed_tr.push(files.join([tr_dir, rid]))
  }
}

///|
fn collect_restore_tr_allowlist(
  files : Files,
  d : @sql.Db,
  data_dir : String,
  merging : Bool,
  imported_only : Bool,
  auth_rooms : Set[String]?,
) -> Array[String] raise {
  let existing_rids : Set[String] = Set::new()
  if merging && imported_only {
    for er in d.all("SELECT rt, id FROM temp.existing_runtime_ids", []) {
      let eid = field_text(er, "id")
      if eid != "" {
        existing_rids.add(field_text(er, "rt") + "\u{00}" + eid)
        existing_rids.add("\u{00}" + eid)
      }
    }
  }
  let allowed_tr : Array[String] = []
  let add_entry = (skey : String, sws : String, rt : String, rid : String, prof : String) => {
    if rt == "" || rid == "" || !valid_single_filename(rt) || !valid_single_filename(rid) { return }
    if merging && imported_only {
      let lrid = rid.to_lower()
      if existing_rids.contains(rt.to_lower() + "\u{00}" + lrid) || existing_rids.contains("\u{00}" + lrid) { return }
    }
    add_restore_tr_entry(files, data_dir, allowed_tr, skey, sws, rt, rid, prof)
  }
  let s_sql = if imported_only {
    "SELECT s.key, s.runtime, s.runtime_session_id, s.profile, s.workspace FROM sessions s JOIN temp.imported_sessions ises ON ises.key = s.key"
  } else {
    "SELECT key, runtime, runtime_session_id, profile, workspace FROM sessions"
  }
  for sr in d.all(s_sql, []) {
    let skey = field_text(sr, "key")
    let sws = field_text(sr, "workspace")
    if auth_rooms is Some(ar) {
      if files.session_room_dir_of(data_dir, skey) is Some(r) { ar.add(files.key(r)) }
      if sws != "" && files.session_room_of_path(data_dir, sws) is Some(wr) && files.base_of(wr) == skey { ar.add(files.key(wr)) }
    }
    add_entry(skey, sws, field_text(sr, "runtime"), field_text(sr, "runtime_session_id"), field_text(sr, "profile"))
  }
  let rs_sql = if imported_only {
    if merging {
      Some("SELECT irs.session_key, irs.id, irs.runtime, irs.profile, s.runtime AS s_runtime, s.profile AS s_profile, s.workspace FROM temp.imported_runtime_sessions irs JOIN sessions s ON s.key = irs.session_key WHERE irs.session_key NOT IN (SELECT key FROM temp.existing_sessions)")
    } else {
      Some("SELECT irs.session_key, irs.id, irs.runtime, irs.profile, s.runtime AS s_runtime, s.profile AS s_profile, s.workspace FROM temp.imported_runtime_sessions irs JOIN sessions s ON s.key = irs.session_key")
    }
  } else if d.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'runtime_sessions'", []).length() > 0 {
    Some("SELECT rs.session_key, rs.id, rs.runtime, rs.profile, s.runtime AS s_runtime, s.profile AS s_profile, s.workspace FROM runtime_sessions rs JOIN sessions s ON s.key = rs.session_key")
  } else {
    None
  }
  if rs_sql is Some(sql) {
    for rr in d.all(sql, []) {
      let rt0 = field_text(rr, "runtime")
      let prof0 = field_text(rr, "profile")
      add_entry(field_text(rr, "session_key"), field_text(rr, "workspace"), if rt0 != "" { rt0 } else { field_text(rr, "s_runtime") }, field_text(rr, "id"), if prof0 != "" { prof0 } else { field_text(rr, "s_profile") })
    }
  }
  allowed_tr
}

///|
fn refilter_legacy_pending_restore(files : Files, d : @sql.Db, head_dir : String, data_dir : String) -> Int raise {
  let mut dropped = 0
  let auth_rooms : Set[String] = Set::new()
  let allowed_tr = collect_restore_tr_allowlist(files, d, data_dir, false, false, Some(auth_rooms))
  for f in d.all("SELECT path FROM replica_restore_files", []) {
    let p = field_text(f, "path")
    let ok = match (try Ok(files.valid_restore_attachment_shape(data_dir, p)) catch { e => Err(e) }) {
      Ok(shaped) => files.session_room_of_path(data_dir, shaped) is Some(ar) && auth_rooms.contains(files.key(ar))
      Err(_) => false
    }
    if !ok {
      ignore(d.run("DELETE FROM replica_restore_files WHERE path = ?", [s(p)]))
      dropped += 1
    }
  }
  for tr in d.all("SELECT path, room FROM replica_restore_transcripts", []) {
    let orig_p = field_text(tr, "path")
    let room_opt : String? = match tr.get("room") { Some(String(r)) if r != "" => Some(moved(files, r, head_dir, data_dir)); _ => None }
    let dest = carried_to(files, orig_p, head_dir, data_dir, room_opt)
    if !(files.is_transcript_path(data_dir, dest) && files.transcript_path_allowed(data_dir, dest, allowed_tr)) {
      ignore(d.run("DELETE FROM replica_restore_transcripts WHERE path = ?", [s(orig_p)]))
      dropped += 1
    }
  }
  dropped
}

///|
fn words(e : Error) -> String {
  match e {
    @wire.ShellError(m) => m
    Failure(m) => m
    NotEmpty => not_empty_words
    FilesPending(_, m) => m
    @jsjson.SyntaxError(m) => m
    e => e.to_string()
  }
}

///|
/// `text` written to `path` whole: beside it under a name no other write of this process takes (`@host.unique_tmp`, L13),
/// renamed over it; what was written beside let go of where that fails.
fn write_beside(files : Files, path : String, text : String) -> Unit raise {
  let tmp = @host.unique_tmp(path)
  errdefer (files.remove(tmp) catch { _ => () })
  ignore(files.write(tmp, text))
  files.rename(tmp, path)
}

///|
/// That this station took `origin`'s place (`addFormerly`).
fn add_formerly(files : Files, data : String, origin : String) -> Unit raise {
  let file = files.join([data, "replica", "formerly.json"])
  let list = match (try { Some(read_json(files, file)) } catch { _ => None }) {
    Some(Arr(items)) => items
    _ => []
  }
  let list = if list.iter().any(x => x is Str(u) && @jsjson.sanitize_str(u) == origin) { list } else { list + [str(origin)] }
  files.mkdir(files.dirname(file))
  write_beside(files, file, stringify(Arr(list)))
}

///|
/// The restore brought to this station before, put in as its store is about to open (`takeBack`): what it was, or none
/// where none waited.
pub async fn take_back(host : @host.Host, sep : String, data : String, db : String, now : Double) -> JValue? {
  let files = { host, sep }
  let restore = files.join([data, "restore"])
  let ready = match (try { Some(read_json(files, files.join([restore, "ready.json"]))) } catch { _ => None }) {
    Some(r) => r
    None => return None
  }
  let dir = files.join([restore, "copy"])
  let origin = text_of(get(ready, "origin")).unwrap_or("")
  let field = (k : String) => get(ready, k).unwrap_or(Null)
  let mut outcome : JValue = Obj([
    ("origin", field("origin")),
    ("name", field("name")),
    ("from", field("from")),
    ("at", Num(now)),
    ("rows", Obj([])),
    ("files", Num(0.0)),
    ("missing", Num(0.0)),
    ("error", Null),
    ("reason", Null),
    ("pending", Bool(false)),
    ("left", Num(0.0)),
  ])
  let gen = text_of(get(ready, "gen")).unwrap_or("")
  let attempt = async fn() {
    let merge = get(ready, "merge") is Some(Bool(true))
    let connects = get(ready, "connects").unwrap_or(Obj([]))
    let (rows, placed, missing) = build(host, files, db, files.join([dir, gen]), files.join([dir, "files"]), data, now, merge, connects, get(ready, "ws"))
    add_formerly(files, data, origin)
    outcome = set(outcome, "rows", rows)
    outcome = set(outcome, "files", Num(placed.to_double()))
    outcome = set(outcome, "missing", Num(missing.to_double()))
  }
  attempt() catch {
    e => {
      let message = words(e)
      outcome = set(outcome, "error", str(message))
      let lower = message.to_lower()
      let reason = match e {
        NotEmpty => "notEmpty"
        _ =>
          if lower.contains("enospc") || lower.contains("disk is full") || lower.contains("no space left on device") {
            "full"
          } else {
            "error"
          }
      }
      outcome = set(outcome, "reason", str(reason))
      if e is FilesPending(left, _) {
        add_formerly(files, data, origin)
        outcome = set(outcome, "pending", Bool(true))
        outcome = set(outcome, "left", Num(left.to_double()))
      }
    }
  }
  let out = files.join([data, "replica", "restored.json"])
  files.mkdir(files.dirname(out))
  write_beside(files, out, stringify(outcome))
  if !(get(outcome, "pending") is Some(Bool(true))) {
    files.remove(restore, recursive=true)
  }
  Some(ready)
}

///|
fn strip_untrusted_attachment_paths(raw_json : String, strip_set : Set[String]) -> String? {
  if raw_json == "" || raw_json == "[]" {
    return None
  }
  let parsed = try Some(@jsjson.parse(raw_json)) catch { _ => None }
  guard parsed is Some(Arr(items)) else { return None }
  let mut changed = false
  let out : Array[JValue] = []
  for item in items {
    match item {
      Obj(entries) => {
        let mut hit = false
        for e in entries {
          if e.0 == "path" && e.1 is Str(p) && strip_set.contains(p) {
            hit = true
          }
        }
        if hit {
          changed = true
          let next_entries : Array[(String, JValue)] = []
          for e in entries {
            if e.0 == "path" {
              next_entries.push(("path", str("")))
            } else {
              next_entries.push(e)
            }
          }
          out.push(Obj(next_entries))
        } else {
          out.push(item)
        }
      }
      _ => out.push(item)
    }
  }
  if changed {
    Some(stringify(Arr(out)))
  } else {
    None
  }
}
