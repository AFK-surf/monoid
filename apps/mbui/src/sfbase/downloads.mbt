// Files downloaded to this device by the core (client/core-ts views/downloads.ts): a chat's, a drive's, a folder of it
// zipped, asked of it from whatever page (a preview's 下载, a card's ↻, a drive's row), fetched by it whatever becomes
// of that page and of the app (written down until saved, going on as the app starts again); how far each has come said
// by its `downloads` topic, which every page reads (the preview, the message's file, the drive's row). Once all of one
// is here, the app takes it (`download.take`, once) whatever page shows, reads it a part at a time (`download.read`:
// off the device, not from the station again) into
// the system's downloads (@ui.keep_begin: never whole in memory), and once the host has answered says it is done, with
// where the system put it (`download.done`: where the core can read it back from there, that is the file's copy on the
// device; the web's is only the file's name, which the core reads nothing from).

///|
/// The ready ones being saved (by their id: taken, not taken again while the core's list still says ready), and how
/// many could not be read since the last frame (下载失败).
priv struct Downloads {
  saving : Map[String, Bool]
  mut unread : Int
}

///|
let downloads : Downloads = { saving: {}, unread: 0 }

///|
/// Where a file downloaded during this run was saved on this device, keyed by `saved_key_chat` / `saved_key_drive`,
/// so open previews immediately offer 在访达中显示 without waiting for another round-trip.
let saved_paths : @sf.LiveMap[String, String] = @sf.LiveMap::new()

///|
/// Plain mirror of `saved_paths` for untracked cleanup in `forget_saved` without subscribing to every key.
let saved_paths_raw : Map[String, String] = Map([])

///|
fn saved_paths_put(key : String, at : String) -> Unit {
  if key == "" || at == "" {
    return
  }
  saved_paths[key] = at
  saved_paths_raw[key] = at
}

///|
/// Clear a stale saved path from the global run map and from every open viewer holding `at`.
fn forget_saved(key : String, at : String) -> Unit {
  if key != "" {
    saved_paths.remove(key)
    saved_paths_raw.remove(key)
  }
  if at != "" {
    let gone : Array[String] = []
    for k, v in saved_paths_raw {
      if v == at {
        gone.push(k)
      }
    }
    for k in gone {
      saved_paths.remove(k)
      saved_paths_raw.remove(k)
    }
    viewer_saved_forget(at)
  }
}

///|
fn saved_key_chat(station : String, key : String, name : String) -> String {
  if station == "" || key == "" || name == "" {
    ""
  } else {
    "chat\n" + station + "\n" + key + "\n" + name
  }
}

///|
fn saved_key_drive(station : String, root : String, path : String, mtime : Double) -> String {
  if station == "" || root == "" {
    ""
  } else {
    "drive\n" + station + "\n" + root + "\n" + path + "\n" + mtime.to_int64().to_string()
  }
}

///|
/// None being saved (a sign-out, a test's start).
pub fn downloads_reset() -> Unit {
  downloads.saving.clear()
  downloads.unread = 0
  saved_paths.clear()
  saved_paths_raw.clear()
  opens_after.clear()
  viewer_saved_reset()
}

///|
/// The file a message names (`station`, its session `key`, its `name` at the station, its `size` as the message says)
/// downloaded by the core: one under way or ready is that one, a failed one starts again. `from`: where it was opened
/// (Viewer::opened_from), listed with it.
pub fn download_start(src : Source, station : String, key : String, name : String, size : Double, from? : Json) -> Unit {
  let p : Map[String, Json] = {
    "station": Json::string(station),
    "key": Json::string(key),
    "name": Json::string(name),
    "size": Json::number(size),
  }
  match from {
    Some(f) => p["from"] = f
    None => ()
  }
  (src.call)("download.start", Json::object(p), answer_unread)
}

///|
/// A file of a station's drive (`root`, `path`; its `name`, its `size` and `mtime` as its folder lists it, 0 where not
/// known) downloaded by the core: one under way or ready is that one, a failed one starts again.
pub fn download_start_drive(
  src : Source,
  station : String,
  root : String,
  path : String,
  name : String,
  size : Double,
  mtime : Double,
) -> Unit {
  let p : Map[String, Json] = {
    "station": Json::string(station),
    "root": Json::string(root),
    "path": Json::string(path),
    "name": Json::string(name),
    "size": Json::number(size),
    "mtime": Json::number(mtime),
  }
  (src.call)("download.start", Json::object(p), answer_unread)
}

///|
/// A folder of a station's drive downloaded by the core, zipped on the station first (`name`: what the zip is called
/// until the station says).
pub fn download_start_zip(src : Source, station : String, root : String, path : String, name : String) -> Unit {
  let p : Map[String, Json] = {
    "station": Json::string(station),
    "root": Json::string(root),
    "path": Json::string(path),
    "name": Json::string(name),
    "zip": Json::boolean(true),
  }
  (src.call)("download.start", Json::object(p), answer_unread)
}

///|
/// The core's download of a file or folder of a station's drive while it is listed; None when there is none.
pub fn download_of_drive(src : Source, station : String, root : String, path : String) -> Json? {
  let v = src.topic("downloads", {}).get().value
  for d in items(v, "downloads") {
    let d = Some(d)
    if text(d, "station") == station && text(d, "root") == root && text(d, "path") == path && field(d, "root") is Some(_) {
      return d
    }
  }
  None
}

///|
/// The core's download `id`, failed (or waiting for its station), tried again now.
pub fn download_retry(src : Source, id : String) -> Unit {
  (src.call)("download.retry", { "id": Json::string(id) }, answer_unread)
}

///|
/// The core's download `id` called off: stopped, what was fetched of it let go.
pub fn download_cancel(src : Source, id : String) -> Unit {
  (src.call)("download.cancel", { "id": Json::string(id) }, answer_unread)
}

///|
/// The core's download of that file while it is listed: its `progress` (0 to 1), `state`, `active` (not failed) and
/// `statusText`; None when there is none.
pub fn download_of(src : Source, station : String, key : String, name : String) -> Json? {
  let v = src.topic("downloads", {}).get().value
  for d in items(v, "downloads") {
    let d = Some(d)
    if text(d, "station") == station && text(d, "key") == key && text(d, "name") == name {
      return d
    }
  }
  None
}

///|
/// What was opened of that file and let go, being brought after everything else (the core's `downloads`' `keeping`:
/// client/core-ts fill.ts): its `progress`, `state` (going, yielding, waiting, queued), `statusText` and `id`; None
/// while it is not.
pub fn keeping_of(src : Source, station : String, key : String, name : String) -> Json? {
  for k in items(src.topic("downloads", {}).get().value, "keeping") {
    let k = Some(k)
    if text(k, "station") == station && text(k, "key") == key && text(k, "name") == name {
      return k
    }
  }
  None
}

///|
/// The file a message names (as `download_start`'s) loaded (加载): brought onto this device by the core before
/// everything else, from what of it is here already, to play from here; listed with what is brought (`keeping_of`,
/// `wanted`), never saved. `from`: where it was asked, listed with it.
pub fn fill_want(src : Source, station : String, key : String, name : String, size : Double, from : Json) -> Unit {
  let p : Map[String, Json] = {
    "station": Json::string(station),
    "key": Json::string(key),
    "name": Json::string(name),
    "size": Json::number(size),
    "from": from,
  }
  (src.call)("fill.want", Json::object(p), answer_unread)
}

///|
/// The file `id`, given way or waiting after the others, brought at once from now on, as one asked to load
/// (`fill.start`).
pub fn keeping_start(src : Source, id : String) -> Unit {
  (src.call)("fill.start", { "id": Json::string(id) }, answer_unread)
}

///|
/// The file `id` no longer brought (loaded, or after everything else), what came of it kept (`fill.stop`).
pub fn keeping_stop(src : Source, id : String) -> Unit {
  (src.call)("fill.stop", { "id": Json::string(id) }, answer_unread)
}

///|
/// What comes to this device from workspace `ws`'s stations (the `downloads` topic): its downloads (a chat's file, a
/// drive's, a folder zipped), newest first, and what was opened and let go being brought, the one coming first.
pub fn coming_of(src : Source, ws : String) -> (Array[Json], Array[Json]) {
  let v = src.topic("downloads", {}).get().value
  let mine = fn(d : Json) { text(Some(d), "station").has_prefix(ws + "/") }
  (items(v, "downloads").filter(mine), items(v, "keeping").filter(mine))
}

///|
/// Each frame, whatever page shows: a download all here taken (once) and saved.
pub fn downloads_frame(c : @ui.Ctx, src : Source) -> Unit {
  if downloads.unread > 0 {
    downloads.unread = 0
    toast_later(@sf.t("android-chat.file.saveFailed"))
  }
  let listed = items(src.topic("downloads", {}).get().value, "downloads")
  // (taken once the frame's builds are over: every build works it out alike from the list)
  c.after_build("downloads-take", fn() { take_ready(src, listed) })
}

///|
/// Each download of `listed` all here taken (once) and saved.
fn take_ready(src : Source, listed : Array[Json]) -> Unit {
  let ready : Map[String, Bool] = Map([])
  for d in listed {
    if text(Some(d), "state") == "ready" {
      ready[text(Some(d), "id")] = true
    }
  }
  // one taken is not taken again while the list still has it ready (the core's word that it is being saved comes a
  // turn later); once it is not, it is forgotten here
  let gone = []
  for id, _ in downloads.saving {
    if !ready.contains(id) {
      gone.push(id)
    }
  }
  for id in gone {
    downloads.saving.remove(id)
  }
  for d in listed {
    let d = Some(d)
    let id = text(d, "id")
    if text(d, "state") != "ready" || downloads.saving.contains(id) {
      continue
    }
    downloads.saving[id] = true
    // The station's stored name can have an upload timestamp; the core's title is the sender's filename.
    let title = text(d, "title")
    let (name, size) = (if title == "" { text(d, "name") } else { title }, number(d, "size"))
    let is_zip = flag(d, "zip")
    let is_drive = field(d, "root") is Some(_)
    let station = text(d, "station")
    let key = text(d, "key")
    let root = text(d, "root")
    let path = text(d, "path")
    let stored = text(d, "name")
    (src.call)("download.take", { "id": Json::string(id) }, fn(r) {
      match r {
        Ok(a) if flag(Some(a), "taken") => {
          let saved_key = if is_zip {
            ""
          } else if is_drive {
            saved_key_drive(station, root, path, number(Some(a), "mtime"))
          } else {
            saved_key_chat(station, key, stored)
          }
          save_download(src, id, name, size, saved_key)
        }
        // taken by another page: being saved by it
        Ok(_) => ()
        // (asked again as the list next says it is ready)
        Err(_) => downloads.saving.remove(id)
      }
    })
  }
}

///|
/// A download taken, read off the device a part at a time into the host's keep; done once the host has answered (or
/// when it could not be read: 下载失败).
fn save_download(src : Source, id : String, name : String, size : Double, saved_key : String) -> Unit {
  let done = fn(at : String) {
    let p : Map[String, Json] = { "id": Json::string(id) }
    if at != "" {
      p["at"] = Json::string(at)
    }
    (src.call)("download.done", Json::object(p), answer_unread)
  }
  let keep : Ref[@ui.Keep?] = { val: None }
  // (a picture or a film into a phone's photo album, as keep_bytes keeps one)
  let way = keep_way_of(name)
  let (saved, failed_said) = keep_words(way)
  let failed = fn() {
    match keep.val {
      Some(k) => k.end()
      None => ()
    }
    downloads.unread += 1
    opens_after.remove(saved_key)
    done("")
  }
  fn next(at : Double) {
    let p : Map[String, Json] = {
      "id": Json::string(id),
      "offset": Json::number(at),
      "length": Json::number(drive_part.to_double()),
    }
    (src.read_bytes)("download.read", Json::object(p), fn(r) {
      match r {
        Ok((head, bytes)) => {
          let k = match keep.val {
            Some(k) => Some(k)
            None => {
              keep.val = @ui.keep_begin(name, text(Some(head), "type"), way~)
              keep.val
            }
          }
          guard k is Some(k) else {
            failed()
            return
          }
          if bytes.length() > 0 && !k.append(bytes) {
            failed()
            return
          }
          let total = match field(Some(head), "total") {
            Some(Number(n, ..)) => n
            _ => size
          }
          let to = at + bytes.length().to_double()
          if bytes.length() == 0 || to >= total {
            k.finish()
            keepings.push({
              keep: k,
              name,
              saved,
              failed: failed_said,
              then: fn(kept) {
                match kept {
                  KeptAt(at) => {
                    saved_paths_put(saved_key, at)
                    done(at)
                    if opens_after.contains(saved_key) {
                      opens_after.remove(saved_key)
                      open_file_here(at, name)
                    }
                  }
                  _ => {
                    opens_after.remove(saved_key)
                    done("")
                  }
                }
              },
            })
          } else {
            next(to)
          }
        }
        Err(_) => failed()
      }
    })
  }
  next(0.0)
}

///|
/// What showing a file in its folder is called where the app runs: the Finder's, Explorer's, any other file manager's.
pub fn reveal_words() -> String {
  match @ui.platform() {
    0 => @sf.t("web-main.preview.revealFinder")
    3 => @sf.t("web-main.preview.revealExplorer")
    _ => @sf.t("web-main.preview.revealFolder")
  }
}

///|
/// Whether `path` names a file from the root of a machine's disk (`/…`, `C:\…`, `C:/…`), as a station says a file
/// its agent attached.
fn path_whole(path : String) -> Bool {
  if path.has_prefix("/") {
    return true
  }
  let cs = path.to_array()
  cs.length() > 2 && cs[0].is_ascii_alphabetic() && cs[1] == ':' && (cs[2] == '\\' || cs[2] == '/')
}

///|
/// Where a message's file (`station`, its session `key`, its `name` there, its `size`, its `path` as the message
/// says) is on this device, for it to be shown in its folder (在访达中显示), handed to `then` ("" none): nothing asked
/// where this device shows no file in its folder (a phone, the web); the file itself where its station is this
/// machine; else where it was downloaded to here while it is still there (the core's `download.saved`). Made in a
/// press's handler: `then` at once, or as the core answers.
pub fn file_here(src : Source, station : String, key : String, name : String, size : Double, path : String, then : (String) -> Unit) -> Unit {
  if !@hostapi.reveals_files() || name == "" {
    then("")
  } else if station != "" && station == this_machine() && path_whole(path) {
    then(path)
  } else {
    let p : Map[String, Json] = {
      "station": Json::string(station),
      "key": Json::string(key),
      "name": Json::string(name),
      "size": Json::number(size),
    }
    (src.call)("download.saved", Json::object(p), fn(r) {
      match r {
        Ok(v) => then(text(Some(v), "at"))
        Err(_) => then("")
      }
    })
  }
}

///|
/// Local path of a drive file on this machine (`root` + `path`), when `root` is an absolute disk path.
fn drive_local_path(root : String, path : String) -> String {
  if !path_whole(root) {
    return ""
  }
  if path == "" {
    return root
  }
  let clean_path = if path.has_prefix("/") || path.has_prefix("\\") {
    path.exact_view(start=1).to_owned()
  } else {
    path
  }
  dv_absolute(root, clean_path)
}

///|
/// Where a drive file (`station`, `root`, `path`, `size`, `mtime`) is on this device, for 在访达中显示.
pub fn drive_file_here(
  src : Source,
  station : String,
  root : String,
  path : String,
  size : Double,
  mtime : Double,
  then : (String) -> Unit,
) -> Unit {
  if !@hostapi.reveals_files() || root == "" {
    then("")
  } else if station != "" && station == this_machine() && path_whole(root) {
    then(drive_local_path(root, path))
  } else {
    let p : Map[String, Json] = {
      "station": Json::string(station),
      "root": Json::string(root),
      "path": Json::string(path),
      "size": Json::number(size),
      "mtime": Json::number(mtime),
    }
    (src.call)("download.saved", Json::object(p), fn(r) {
      match r {
        Ok(v) => then(text(Some(v), "at"))
        Err(_) => then("")
      }
    })
  }
}

///|
/// Reveal `at` in the system file manager, toasting `revealGone` if missing; returns whether the host succeeded.
pub fn reveal_here_ok(at : String, name : String) -> Bool {
  if @hostapi.reveal_file(at) {
    true
  } else {
    toast_later(@sf.t("web-main.preview.revealGone", args=[("name", name)]))
    false
  }
}

///|
/// Fire-and-forget wrapper around `reveal_here_ok` for menu items that do not track local reveal state.
pub fn reveal_here(at : String, name : String) -> Unit {
  reveal_here_ok(at, name) |> ignore
}

///|
/// The message's files (saved_key_chat's) handed to the system's browser once they are downloaded here
/// (open_in_browser): one that could not be saved is let go.
// kept across runs: put back by downloads_reset
let opens_after : Map[String, Bool] = Map([])

///|
/// Whether a file on this device can be handed to the system's browser: where the device shows its own files in their
/// folder (reveals_files) and the host's open_url takes a file's address (Windows' takes a web address only).
pub fn opens_in_browser() -> Bool {
  @hostapi.reveals_files() && @ui.platform() != 3
}

///|
/// The `file://` address of `path` on this device, each of its parts escaped.
pub fn file_url(path : String) -> String {
  "file://" + path.split("/").map(fn(p) { @codec.encode_uri_component(p.to_owned()) }).to_array().join("/")
}

///|
fn open_file_here(at : String, name : String) -> Unit {
  if !@ui.open_url(file_url(at)) {
    toast_later(@sf.t("web-main.preview.revealGone", args=[("name", name)]))
  }
}

///|
/// A message's file (file_here's `station`, `key`, `name`, `size`, `path`; `title` as people read its name) opened in
/// the system's default browser: the file itself where it is on this device, else downloaded here first (`from`:
/// download_start's) and opened once saved. Made in a press's handler.
pub fn open_in_browser(
  src : Source,
  station : String,
  key : String,
  name : String,
  size : Double,
  path : String,
  title : String,
  from? : Json,
) -> Unit {
  file_here(src, station, key, name, size, path, fn(at) {
    if at != "" {
      open_file_here(at, title)
    } else {
      let saved_key = saved_key_chat(station, key, name)
      guard saved_key != "" else { return }
      opens_after[saved_key] = true
      download_start(src, station, key, name, size, from?)
    }
  })
}
