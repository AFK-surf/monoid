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
  let f = if from.has_suffix(files.sep) { from.view(end_offset=from.length() - files.sep.length()).to_string() } else { from }
  if path == f {
    return to
  }
  if path.has_prefix(f + files.sep) || path.has_prefix(f + "/") {
    files.join([to, path.view(start_offset=f.length() + 1).to_string()])
  } else {
    path
  }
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
          d.exec("CREATE TEMP TABLE restore_files (path TEXT PRIMARY KEY, hash TEXT NOT NULL) WITHOUT ROWID")
          d.exec("CREATE TEMP TABLE imported_rows (tbl TEXT NOT NULL, rid INTEGER NOT NULL, PRIMARY KEY (tbl, rid)) WITHOUT ROWID")
          d.exec("CREATE TEMP TABLE restore_transcripts (path TEXT PRIMARY KEY, room TEXT, mode INTEGER NOT NULL, chunks_json TEXT NOT NULL) WITHOUT ROWID")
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
          d.exec("CREATE TABLE IF NOT EXISTS replica_restore_files (path TEXT PRIMARY KEY, hash TEXT NOT NULL) WITHOUT ROWID; INSERT OR REPLACE INTO replica_restore_files SELECT path, hash FROM temp.restore_files;")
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
                let s_rows = d.all("SELECT s.workspace FROM thread_sessions ts JOIN sessions s ON s.key = ts.session WHERE ts.thread = ?", [Json::number(tid)])
                let allowed_rooms : Array[String] = []
                let mut has_external_ws = false
                for sr in s_rows {
                  let sws = field_text(sr, "workspace")
                  if sws != "" {
                    match files.session_room_of_path(data_dir, sws) {
                      Some(r) => allowed_rooms.push(r)
                      None => has_external_ws = true
                    }
                  }
                }
                let strip_set : Set[String] = Set::new()
                for cpath in cpaths {
                  if has_nul(cpath) {
                    fail("unsafe restored attachment path containing NUL")
                  }
                  let f_hit = d.all("SELECT hash FROM temp.restore_files WHERE path = ?", [s(cpath)]).length() > 0
                  let shape_res : Result[String, Error] = try Ok(files.valid_restore_attachment_shape(data_dir, cpath)) catch { e => Err(e) }
                  match shape_res {
                    Ok(shaped_path) =>
                      // Always enforce internal room boundary; when allowed_rooms is empty, fail closed
                      // by stripping local path + counting missing (never allow writing into an unowned room).
                      if allowed_rooms.length() == 0 {
                        strip_set.add(cpath)
                        if f_hit {
                          ignore(d.run("DELETE FROM replica_restore_files WHERE path = ?", [s(cpath)]))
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
                          fail("unsafe restored attachment outside thread session room: \{shaped_path}")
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
                        ignore(d.run("DELETE FROM replica_restore_files WHERE path = ?", [s(cpath)]))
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
          d.exec("CREATE TABLE IF NOT EXISTS replica_restore_transcripts (path TEXT PRIMARY KEY, room TEXT, mode INTEGER NOT NULL, chunks_json TEXT NOT NULL) WITHOUT ROWID; INSERT OR REPLACE INTO replica_restore_transcripts SELECT path, room, mode, chunks_json FROM temp.restore_transcripts;")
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
    d.exec("CREATE TABLE IF NOT EXISTS replica_restore_transcripts (path TEXT PRIMARY KEY, room TEXT, mode INTEGER NOT NULL, chunks_json TEXT NOT NULL) WITHOUT ROWID")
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
      for table in ["entries", "letters"] {
        let mut after = 0.0
        while true {
          let page_rows = d.all("SELECT rowid AS r, thread, attachments FROM \{table} WHERE rowid > ? AND attachments IS NOT NULL AND attachments <> '[]' ORDER BY rowid LIMIT 500", [Json::number(after)])
          for p in page_rows {
            for path in attached_paths(row_of(p)) {
              guard d.all("SELECT hash FROM replica_restore_files WHERE path = ?", [s(path)]) is [f, ..] else { continue }
              let safe_res : Result[String, Error] = try Ok(files.safe_restore_attachment(data_dir, path)) catch { e => Err(e) }
              let safe_path = match safe_res {
                Ok(sp) => sp
                Err(e) => {
                  if files.session_room_of_path(data_dir, path) is None {
                    let tid = field_num(p, "thread")
                    let ext_rows = d.all("SELECT s.workspace FROM thread_sessions ts JOIN sessions s ON s.key = ts.session WHERE ts.thread = ?", [Json::number(tid)])
                    let mut is_ext = false
                    for er in ext_rows {
                      let sws = field_text(er, "workspace")
                      if sws != "" && files.session_room_of_path(data_dir, sws) is None {
                        is_ext = true
                        break
                      }
                    }
                    if is_ext {
                      missing += 1
                      continue
                    }
                  }
                  raise e
                }
              }
              let hash = field_text(f, "hash")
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
              match files.hash(from) {
                Some(actual) => if actual != hash {
                  missing += 1
                  continue
                }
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
              try {
                files.copy(from, tmp)
                files.rename(tmp, safe_path)
              } catch {
                e => {
                  files.remove(tmp) catch { _ => () }
                  raise e
                }
              }
              placed += 1
            }
          }
          if page_rows.length() < 500 {
            break
          }
          after = field_num(page_rows[page_rows.length() - 1], "r")
        }
      }
      // Transcript files: remap path via carried_to, enforce whitelist, stream-decompress chunks into place.
      let materialize_tr = async fn(chunks : Array[String], tmp : String) {
        if chunks.length() == 0 {
          ignore(host.shell("fs.put", { "path": Json::string(tmp), "offset": Json::number(0.0), "truncate": Json::boolean(true), "sync": Json::boolean(true) }, bytes=b""))
        } else {
          let mut offset = 0.0
          for ch in chunks {
            let chunk_path = files.join([from_files, ch])
            let (_, plain_opt) = host.shell("zstd.unpack", { "path": Json::string(chunk_path), "most": Json::number(67108864.0) })
            guard plain_opt is Some(plain) else { fail("zstd.unpack returned no bytes") }
            ignore(host.shell("fs.put", { "path": Json::string(tmp), "offset": Json::number(offset) }, bytes=plain))
            offset += plain.length().to_double()
          }
          ignore(host.shell("fs.put", { "path": Json::string(tmp), "offset": Json::number(offset), "truncate": Json::boolean(true), "sync": Json::boolean(true) }, bytes=b""))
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
            let ch_path = match files.safe_blob(from_files, ch) {
              Some(b) => b
              None => {
                all_present = false
                break
              }
            }
            match files.hash(ch_path) {
              Some(actual) => if actual != ch {
                all_present = false
                break
              }
              None => {
                all_present = false
                break
              }
            }
          }
          match files.lstat(safe_dest) {
            Some(("file", _, _, _)) => {
              if !all_present {
                missing += 1
                continue
              }
              let tmp_chk = "\{safe_dest}.\{files.random(6)}.verify"
              let matched = try {
                materialize_tr(chunks, tmp_chk)
                let eq = match (files.hash(tmp_chk), files.hash(safe_dest)) {
                  (Some(h1), Some(h2)) => h1 == h2
                  _ => false
                }
                files.remove(tmp_chk) catch { _ => () }
                eq
              } catch {
                _ => {
                  files.remove(tmp_chk) catch { _ => () }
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
          let tmp = "\{safe_dest}.\{files.random(6)}.restoring"
          if files.lstat(tmp) is Some(_) {
            fail("refusing to overwrite existing temp file: \{tmp}")
          }
          try {
            materialize_tr(chunks, tmp)
            let raw_mode = field_num(row, "mode").to_int()
            let safe_mode = if raw_mode > 0 { (raw_mode & 0o644) | 0o600 } else { 0o644 }
            ignore(files.call("fs.chmod", { "path": Json::string(tmp), "mode": Json::number(safe_mode.to_double()) }))
            files.rename(tmp, safe_dest)
            placed += 1
          } catch {
            e => {
              files.remove(tmp) catch { _ => () }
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
