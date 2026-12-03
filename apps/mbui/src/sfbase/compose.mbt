// What is being written to a chat as the core keeps it (still.fail web/src/draft.ts useDraft; the core's composer.ts, the
// `composer` topic, by the draft's key: `<station>:<chat>`, `new:<workspace>` the workspace's new chat): its words,
// the passages it quotes, the files going up to the station (the core sends them up and says how far), whether it can
// be sent, what went wrong. Each chat has its own while the page shows another; the core keeps each on the device as the
// chat's draft. This only shows it and says what is done to it: what is typed is the page's at once (and told to the
// core as it is typed), the rest as the page has done it until the core has it too.

///|
/// A draft as the page has it: its words (the field's, at once), and the rest as the core last said it, or as the page
/// did it while the core has not answered (`pending` calls under way, the core's `version` they were answered at,
/// the `rev` of the core's own words shown, the topic's version adopted).
pub(all) struct Writing {
  key : String
  field : @ui.Field
  text : @signals.Computed[String]
  quotes : @signals.Computed[Array[Json]]
  files : @signals.Computed[Array[Json]]
  focus : @signals.Computed[String]
  starting : @signals.Computed[Bool]
  error : @signals.Computed[String]
  ready : @signals.Computed[Bool]
  uploading : @signals.Computed[Bool]
  pending : @signals.Signal[Int]
  priv state : WritingState
  priv following : @signals.Computed[Unit]
  /// what `take` took, put back by `restore`
  mut taken : (String, Array[Json], Array[Json])?
}

///|
/// Monotonic recovery state when a local fallback rescued a taken draft after `composer.restore`
/// failed: `NeedRestore` -> `NeedText` -> `Synced`. Keeping restore and text sync distinct ensures
/// a partial retry (`composer.restore` succeeds, `composer.text` fails) never re-runs `restore` and
/// gets stuck on `back: false`.
#derive(Eq)
priv enum CoreSync {
  Synced
  NeedText
  NeedRestore
}

///|
priv struct WritingState {
  field : @ui.Field
  text : @signals.Signal[String]
  quotes : @signals.Signal[Array[Json]]
  files : @signals.Signal[Array[Json]]
  focus : @signals.Signal[String]
  starting : @signals.Signal[Bool]
  error : @signals.Signal[String]
  ready : @signals.Signal[Bool]
  uploading : @signals.Signal[Bool]
  pending : @signals.Signal[Int]
  mut acked : Double
  mut seen_rev : Double
  mut adopted : Int
  mut generation : Int
  /// The committed words when a different core revision arrived during input-method composition.
  mut composing_base : String?
  mut moves_by_user : Bool
  mut seen_user_seq : Int
  /// Blocks `writing_adopt` from overwriting a locally rescued draft and tells `writing_take` which
  /// core sync step is still needed before taking again.
  mut core_sync : CoreSync
}

///|
priv struct WritingCached {
  source : Source
  key : String
  value : Writing
  /// when it was last asked for (writing_cache_tick's count)
  mut used : Int
}

///|
let writing_cache : Ref[Array[WritingCached]] = Ref([])

///|
/// How many drafts are kept beyond those in use (writing_cache_trim): one each chat opened in a run, else.
let writing_cache_max : Int = 32

///|
/// A count of the drafts asked for (WritingCached's `used`).
// kept across runs: put back by writings_reset (sfbase's reset)
let writing_cache_tick : Ref[Int] = { val: 0 }

///|
/// Each draft by its key, as the page has it.
pub let writings : Map[String, Writing] = Map([])

///|
/// The pictures of the files picked or pasted here, by their id: shown at once from their bytes (until the file leaves
/// the draft), and the station each went up to with its bytes (one sent to another station goes up again there).
pub let writing_pictures : Map[String, String] = Map([])

///|
/// What a node of the window's tree read of writing_pictures (writing_picture_told): told as one is kept or let go.
// kept across runs: told again by writings_reset as writing_pictures is emptied
let writing_pictures_told : @signals.Signal[Int] = @signals.signal(0)

///|
fn writing_pictures_tell() -> Unit {
  writing_pictures_told.set(writing_pictures_told.untracked() + 1)
}

///|
/// The picture of file `id` picked or pasted here (writing_pictures) read by a node of the window's tree: told as it
/// is kept or let go, where reading the map alone tells nothing.
pub fn writing_picture_told(id : String) -> String? {
  writing_pictures_told.get() |> ignore
  writing_pictures.get(id)
}

///|
/// The picture of file `id` picked or pasted here kept (writing_pictures), what reads it by a node told.
pub fn writing_picture_put(id : String, picture : String) -> Unit {
  writing_pictures[id] = picture
  writing_pictures_tell()
}

///|
fn writing_picture_drop(id : String) -> Unit {
  if writing_pictures.contains(id) {
    writing_pictures.remove(id)
    writing_pictures_tell()
  }
}

///|
let writing_went : Map[String, (String, String, Bytes)] = Map([])

///|
/// The videos added here, read whole, that the host has no picture of (no address for them: @hostapi.Picked.src), by
/// their id: their picture their first frame, drawn here from their bytes (writing_went) by writing_stills.
// kept across runs: put back by writings_reset (sfbase's reset)
let writing_unseen : Set[String] = Set([])

///|
/// The still of video `id` waiting here that the host has no picture of, made from its bytes for a node of the window's
/// tree `v` (a composer's tile made as nodes): its tile's picture and its message's once made, as it
/// comes ("" while it does, none to be had: "!").
pub fn writing_still_node(v : @view.View, id : String) -> () -> String {
  guard writing_unseen.contains(id) && writing_went.get(id) is Some((station, name, bytes)) else {
    return fn() { writing_picture_told(id).unwrap_or("") }
  }
  let still = bytes_first_frame_node(v, "draft/" + id, name, bytes)
  v.reacts(still, fn(k) {
    guard k != "" && writing_unseen.contains(id) else { return }
    writing_unseen.remove(id)
    if k != "!" {
      writing_picture_put(id, k)
      sent_picture_kept("upload\u{1}" + id, k)
      for _, w in writings {
        for f in writing_files(w) {
          let o = Some(f)
          if text(o, "id") == id {
            let path = text(field(o, "done"), "path")
            if path != "" {
              sent_picture_kept(sent_key(station, path), k)
            }
          }
        }
      }
    }
  })
  still
}

///|
/// The station each file added here goes up to, by its id.
// kept across runs: put back by writings_reset (sfbase's reset)
let writing_stations : Map[String, String] = Map([])

///|
/// Whether file `id` of a draft was put up from here (picked or pasted here: writing_add), which every message it goes
/// with says (Attachment.upload: file_key).
pub fn writing_put_here(id : String) -> Bool {
  writing_stations.contains(id)
}

///|
/// What each file picked or pasted here is (file_seed, held_seed), by its id: the same one added again while it is in
/// its draft is not added twice.
// kept across runs: put back by writings_reset (sfbase's reset)
let writing_seeds : Map[String, String] = Map([])

///|
/// User-initiated draft transition count per draft key (`writing_act` with `moves=true`), shared across wrapped
/// `Source` handles (e.g. `page_entry_source`) for the same draft key.
// kept across runs: put back by writings_reset (sfbase's reset)
let writing_user_seq : Map[String, Int] = Map([])

///|
/// Whether draft `w` has the file `seed` names already (writing_seeds).
fn writing_has(w : Writing, seed : String) -> Bool {
  let files = w.state.files.get()
  for i in 0..<files.length() {
    if writing_seeds.get(text(Some(files[i]), "id")) == Some(seed) {
      return true
    }
  }
  false
}

///|
/// The files added here, counted (each its own id).
let writing_n : Ref[Int] = { val: 0 }

///|
pub fn writings_reset() -> Unit {
  given_reset()
  drafts_given.set([])
  writing_stations.clear()
  for cached in writing_cache.val {
    cached.value.following.dispose()
  }
  // Array::clear keeps removed slots alive; drop its backing array when the app releases its drafts.
  writing_cache.val = []
  writing_cache_tick.val = 0
  writings.clear()
  writing_pictures.clear()
  writing_pictures_tell()
  writing_went.clear()
  writing_unseen.clear()
  writing_seeds.clear()
  writing_user_seq.clear()
  writing_n.val = 0
  writing_recalled.clear()
  writing_taken_kept.clear()
}

///|
/// Read one field and follow the shared core resource for as long as the computed has graph readers.
fn[T] writing_value(value : @signals.Signal[T], following : @signals.Computed[Unit], same : (T, T) -> Bool) -> @signals.Computed[T] {
  @signals.computed_following_by(fn(_) { value.get() }, following, same~)
}

///|
/// A draft is shared by its source and key, independent of which page or node reads it.
fn writing_cached(src : Source, key : String) -> Writing {
  writing_cache_tick.val += 1
  let mut cached : Int? = None
  for i in 0..<writing_cache.val.length() {
    let w = writing_cache.val[i]
    if physical_equal(w.source, src) && w.key == key {
      cached = Some(i)
      break
    }
  }
  match cached {
    Some(i) => {
      writing_cache.val[i].used = writing_cache_tick.val
      writing_cache.val[i].value
    }
    None => {
      let state : WritingState = {
        field: @ui.Field::new(),
        text: @signals.signal("", same=fn(a, b) { a == b }),
        quotes: @signals.signal([], same=fn(a, b) { a == b }),
        files: @signals.signal([], same=fn(a, b) { a == b }),
        focus: @signals.signal("", same=fn(a, b) { a == b }),
        starting: @signals.signal(false),
        error: @signals.signal("", same=fn(a, b) { a == b }),
        ready: @signals.signal(false),
        uploading: @signals.signal(false),
        pending: @signals.signal(0),
        acked: 0.0,
        seen_rev: -1.0,
        adopted: -1,
        generation: -1,
        composing_base: None,
        moves_by_user: false,
        seen_user_seq: writing_user_seq.get(key).unwrap_or(0),
        core_sync: Synced,
      }
      let topic = src.topic("composer", { "key": Json::string(key) })
      // (the draft's own reactions, held while a field of it is read, stopped as the last reader leaves: the
      // field's words followed for what the core reads of them, and the core's composer topic adopted)
      let following = @signals.held_while_read(fn() {
        // (what the core reads of its field's words: its marks, its `@` words, refs.mbt; its `/` skills, skills.mbt)
        refs_follow(src, key, state.field)
        skills_follow(key, state.field)
        @signals.effect(fn() {
          let t = topic.get()
          state.pending.get() |> ignore
          let composing = state.field.composing()
          @signals.untracked(fn() {
            let (generation, fresh) = (src.generation)("composer", { "key": Json::string(key) })
            writing_adopt(key, state, t.value, t.version, generation, fresh, composing)
          })
        })
        |> ignore
      })
      let w : Writing = {
        key,
        field: state.field,
        text: writing_value(state.text, following, fn(a, b) { a == b }),
        quotes: writing_value(state.quotes, following, fn(a, b) { a == b }),
        files: writing_value(state.files, following, fn(a, b) { a == b }),
        focus: writing_value(state.focus, following, fn(a, b) { a == b }),
        starting: writing_value(state.starting, following, fn(a, b) { a == b }),
        error: writing_value(state.error, following, fn(a, b) { a == b }),
        ready: writing_value(state.ready, following, fn(a, b) { a == b }),
        uploading: writing_value(state.uploading, following, fn(a, b) { a == b }),
        pending: state.pending,
        state,
        following,
        taken: None,
      }
      writing_cache.val.push({ source: src, key, value: w, used: writing_cache_tick.val })
      writings[key] = w
      writing_cache_trim(w)
      w
    }
  }
}

///|
/// The drafts kept beyond writing_cache_max let go of, the least lately asked for first, of those nothing holds: none a
/// field of which is read (its reactions followed), sent and not yet answered (`taken`), with calls to the core under
/// way, or written in now; `kept` (the one just made) never. What the core keeps of it stays: asked for again, it is
/// made anew from the core's composer topic.
fn writing_cache_trim(kept : Writing) -> Unit {
  @signals.untracked(fn() {
    while writing_cache.val.length() > writing_cache_max {
      let mut oldest = -1
      for i, cached in writing_cache.val {
        let w = cached.value
        if physical_equal(w, kept) ||
          w.following.watched() ||
          w.taken is Some(_) ||
          w.state.core_sync != Synced ||
          w.pending.untracked() != 0 ||
          w.field.focused() {
          continue
        }
        if oldest < 0 || cached.used < writing_cache.val[oldest].used {
          oldest = i
        }
      }
      guard oldest >= 0 else { break }
      let cached = writing_cache.val.remove(oldest)
      cached.value.following.dispose()
      if writings.get(cached.key) is Some(w) && physical_equal(w, cached.value) {
        writings.remove(cached.key)
      }
    }
  })
}

///|
/// The shared draft, followed by what reads its fields. An untracked call only reads the current topic once.
pub fn writing(src : Source, key : String) -> Writing {
  let w = writing_cached(src, key)
  if @signals.active_sub() is Some(_) {
    w.following.get()
  } else {
    let t = src.topic("composer", { "key": Json::string(key) }).get()
    @signals.untracked(fn() {
      let (generation, fresh) = (src.generation)("composer", { "key": Json::string(key) })
      writing_adopt(key, w.state, t.value, t.version, generation, fresh, w.field.composing())
    })
  }
  w
}

///|
/// The core's value shown, unless the page has done something it has not answered yet; its own words (a new `rev`:
/// read back, taken, put back, carried on) into the field.
fn writing_adopt(key : String, w : WritingState, v : Json?, version : Int, generation : Int, fresh : Bool, composing : Bool) -> Unit {
  if w.generation != generation {
    // A restarting client keeps the old value visible until the new core answers. Do not count that old revision as
    // the new core's: its first value can have the same revision but different contents.
    if !fresh && v is Some(_) {
      return
    }
    // A new core has its own composer version and revision sequence.
    w.generation = generation
    w.acked = 0.0
    w.adopted = -1
    w.seen_rev = -1.0
    w.composing_base = None
  }
  if v is None && version == 0 {
    // A fresh subscription has its own message count even within the same core lifetime.
    w.adopted = -1
  }
  guard v is Some(Object(_)) else { return }
  if w.core_sync != Synced || w.pending.get() > 0 || number(v, "version") < w.acked ||
    (w.adopted == version && (composing || w.composing_base is None)) {
    return
  }
  w.adopted = version
  @signals.start_batch()
  let q_new = items(v, "quotes")
  let f_new = items(v, "files")
  let u_seq = writing_user_seq.get(key).unwrap_or(0)
  let from_user_seq = u_seq != w.seen_user_seq
  if from_user_seq {
    w.seen_user_seq = u_seq
    w.moves_by_user = u_seq > 0
  } else if q_new.length() != w.quotes.untracked().length() || f_new.length() != w.files.untracked().length() {
    w.moves_by_user = false
  }
  w.quotes.set(q_new)
  w.files.set(f_new)
  // a picture picked here (a quote's too: a mark's screenshot), up: its message drawn from it as picked, by the name
  // the station keeps it under (sent.mbt)
  let files = w.files.get() + w.quotes.get().filter_map(fn(q) { field(Some(q), "own") })
  for f in files {
    let o = Some(f)
    match (writing_pictures.get(text(o, "id")), writing_stations.get(text(o, "id")), field(o, "done")) {
      (Some(picture), Some(station), Some(done)) if text(Some(done), "path") != "" =>
        sent_picture_kept(sent_key(station, text(Some(done), "path")), picture)
      _ => ()
    }
  }
  w.focus.set(text(v, "focus"))
  w.starting.set(flag(v, "starting"))
  w.error.set(text(v, "error"))
  w.ready.set(flag(v, "ready"))
  w.uploading.set(flag(v, "uploading"))
  let rev = number(v, "rev")
  if rev != w.seen_rev || (!composing && w.composing_base is Some(_)) {
    let words = text(v, "text")
    if composing && w.field.text() != words {
      // Leave marked text alone. When it ends, a cancel adopts the latest core words; a committed edit keeps its own.
      if w.composing_base is None {
        w.composing_base = Some(w.field.text())
      }
    } else {
      let edited = match w.composing_base {
        Some(base) => !composing && w.field.text() != base
        None => false
      }
      w.composing_base = None
      w.seen_rev = rev
      if !edited {
        if !from_user_seq && w.text.untracked() != words {
          w.moves_by_user = false
        }
        w.text.set(words)
        // (the field shows a message of its history meanwhile: the draft's words go back in it as it comes back)
        if w.field.text() != words && !writing_recalled.contains(key) {
          w.field.set(words)
        }
      }
    }
  }
  @signals.end_batch()
}

///|
/// Has the core do `what` to the draft (`composer.<what>`), what the page shows of it meanwhile done by `show`; `done`
/// its answer. `moves`: what `show` does is a person's act on the draft (a file or a quote put in or taken out), its
/// change shown on its way where the page moves only for a cause (@view.transition); else at once.
fn writing_act(
  src : Source,
  w : Writing,
  what : String,
  params : Map[String, Json],
  show? : (Writing) -> Unit = fn(_) {  },
  done? : (Result[Json, Json]) -> Unit = fn(_) {  },
  bytes? : Bytes,
  moves? : Bool = false,
) -> Unit {
  if src.read_only {
    toast_later(read_only_words)
    return
  }
  @signals.start_batch()
  // (the act told whole inside its transition: what reads the draft is marked by it there, not first by `pending`)
  let act = fn() {
    w.pending.set(w.pending.get() + 1)
    show(w)
  }
  if moves {
    let next = writing_user_seq.get(w.key).unwrap_or(0) + 1
    writing_user_seq[w.key] = next
    w.state.seen_user_seq = next
    w.state.moves_by_user = true
    @view.transition(act)
  } else {
    if what == "take" || what == "restore" {
      writing_user_seq.remove(w.key)
      w.state.seen_user_seq = 0
      w.state.moves_by_user = false
    }
    act()
  }
  @signals.end_batch()
  params["key"] = Json::string(w.key)
  let answered_now = fn(r : Result[Json, Json]) {
    @signals.start_batch()
    match r {
      Ok(a) =>
        match field(Some(a), "version") {
          Some(Number(n, ..)) => w.state.acked = if n > w.state.acked { n } else { w.state.acked }
          _ => ()
        }
      Err(_) => w.state.adopted = -1
    }
    w.pending.set(w.pending.get() - 1)
    done(r)
    @signals.end_batch()
  }
  // (the answer to a person's act on the draft (`moves`): what it settles of that act is the act's, on its way)
  let answered = fn(r : Result[Json, Json]) {
    if moves {
      @view.transition(fn() { answered_now(r) })
    } else {
      answered_now(r)
    }
  }
  match bytes {
    Some(b) => (src.call_bytes)("composer." + what, Json::object(params), b, answered)
    None => (src.call)("composer." + what, Json::object(params), answered)
  }
}

///|
/// The core's calls whose answers change only signals (@core.said, as the app starts; a made-up core's the same): the
/// words of a draft told (`composer.text`: what writing_act does with its answer, `pending` and the version it is at,
/// read by what follows the draft's topic), where a ref is asked at the caret (`ref.at`: refs_ask_at's, what it found
/// set with the signals the menu reads). Taken as they come, what read those is built again, nothing else: not a page
/// whose field had a word typed in it built whole for each.
pub fn calls_said() -> Array[String] {
  ["composer.text", "ref.at", "skill.at"]
}

///|
/// Whether call `name`'s answer changes only signals (calls_said).
pub fn call_said(name : String) -> Bool {
  calls_said().contains(name)
}

///|
/// What is typed, told to the core as it is typed (`composer.text`).
pub fn writing_text(src : Source, w : Writing, words : String) -> Unit {
  if words == w.text.get() {
    return
  }
  let was_need_text = w.state.core_sync == NeedText
  @signals.start_batch()
  w.state.text.set(words)
  writing_act(src, w, "text", { "text": Json::string(words) }, done=fn(r) {
    // Only clear local-fallback sync state when this edit started in `NeedText` (no rescued
    // attachments/quotes still waiting for core restore). Never touch `w.taken` during normal
    // typing (an in-flight `composer.text` answering after `writing_take` starts must not clear
    // `w.taken` and leak `writing_pictures` / break restore).
    if was_need_text && w.state.core_sync == NeedText && r is Ok(_) {
      set_core_sync_for_key(w, Synced, clear_taken=true)
    }
  })
  @signals.end_batch()
}

///|
/// Programmatically replaces draft `key`'s text (for example `/btw` prefilling `new:<ws>`), updating the core via
/// `composer.text` and syncing every cached `Writing` handle for `key` across wrapped `Source` instances.
pub fn writing_set_text(src : Source, key : String, words : String, caret? : Int) -> Unit {
  let w = writing(src, key)
  writing_text(src, w, words)
  for cached in writing_cache.val {
    if cached.key == key {
      cached.value.state.text.set(words)
      refs_put(key, cached.value.field, words, caret?)
    }
  }
}

///|
/// A file picked or pasted (`pasted`: long words kept as a file, what the core says of them) going up to `station`
/// (`composer.add`, its bytes beside the call): shown at once, a picture from its bytes, else the host's picture of it
/// (`still`: where the host has it, @hostapi.Picked.src; a video's still); or the picture of the quote `quote` (a
/// mark's screenshot), shown in its card.
pub fn writing_add(
  src : Source,
  w : Writing,
  station : String,
  name : String,
  bytes : Bytes,
  pasted? : Json,
  quote? : String = "",
  still? : String = "",
) -> Unit {
  // (the same file picked or pasted again: one tile, one upload; a quote's picture is its quote's own)
  let seed = file_seed(station, name, bytes)
  let picked = pasted is None && quote == ""
  if picked && writing_has(w, seed) {
    return
  }
  writing_n.val += 1
  let id = "f" + upload_id(w.key + "\u{1}" + seed, writing_n.val)
  if picked {
    writing_seeds[id] = seed
  }
  if pasted is None {
    match @pixels.image_size(bytes) {
      Some(_) => {
        let key = "mem:writing/" + id
        @ui.add_image(key, bytes)
        writing_picture_put(id, key)
        // its message drawn from it, as picked, sent before it is up (it names its upload: sent.mbt)
        sent_picture_kept("upload\u{1}" + id, key)
      }
      None =>
        match host_picture(name, still) {
          "" if preview_kind(name).0 == Some(KVideo) => writing_unseen.insert(id)
          "" => ()
          picture => {
            writing_picture_put(id, picture)
            sent_picture_kept("upload\u{1}" + id, picture)
          }
        }
    }
  }
  writing_went[id] = (station, name, bytes)
  writing_stations[id] = station
  let blob : Map[String, Json] = {
    "hostBytes": [0, Json::number(bytes.length().to_double())],
    "type": Json::string(file_type(name)),
  }
  let one : Map[String, Json] = {
    "id": Json::string(id),
    "name": Json::string(name),
    "size": Json::number(bytes.length().to_double()),
    "blob": Json::object(blob),
  }
  match pasted {
    Some(p) => one["pasted"] = p
    None => ()
  }
  if quote != "" {
    one["quote"] = Json::string(quote)
  }
  let shown : Map[String, Json] = {
    "id": Json::string(id),
    "name": Json::string(name),
    "size": Json::number(bytes.length().to_double()),
  }
  match pasted {
    Some(p) => shown["pasted"] = p
    None => ()
  }
  shown_waiting(src, w, station, shown)
  writing_act(
    src,
    w,
    "add",
    { "station": Json::string(station), "files": Json::array([Json::object(one)]) },
    show=fn(w) {
      if quote == "" {
        w.state.files.set(w.state.files.get() + [Json::object(shown)])
      } else {
        w.state.quotes.set(w.state.quotes.get().map(fn(q) {
          match q {
            Object(m) if text(Some(q), "id") == quote => {
              let n = m.copy()
              n["own"] = Json::object(shown)
              Json::object(n)
            }
            _ => q
          }
        }))
      }
    },
    bytes~,
    moves=true,
  )
}

///|
/// A file the host holds, too big to be read whole (a video: @hostapi.Picked.held), into the draft: the core sends it
/// up to `station`, reading it from the host a part at a time as it goes (`composer.add` with `blob: {hostFile, size,
/// type}`: still.fail's Android app's PickedFiles.kt); its tile the host's picture of it (a video's still).
pub fn writing_add_held(src : Source, w : Writing, station : String, f : @hostapi.Picked) -> Unit {
  // (the same file picked again, where the host has it: one tile, one upload)
  let seed = held_seed(station, f)
  if writing_has(w, seed) {
    return
  }
  writing_n.val += 1
  let id = "f" + upload_id(w.key + "\u{1}held\u{1}" + station + "\u{1}" + f.name + "\u{1}\{f.size}", writing_n.val)
  writing_seeds[id] = seed
  match host_picture(f.name, f.src) {
    "" => ()
    picture => {
      writing_picture_put(id, picture)
      sent_picture_kept("upload\u{1}" + id, picture)
    }
  }
  writing_stations[id] = station
  let one : Map[String, Json] = {
    "id": Json::string(id),
    "name": Json::string(f.name),
    "size": Json::number(f.size),
    "blob": Json::object({
      "hostFile": Json::number(f.held.to_double()),
      "size": Json::number(f.size),
      "type": Json::string(file_type(f.name)),
    }),
  }
  let shown : Map[String, Json] = {
    "id": Json::string(id),
    "name": Json::string(f.name),
    "size": Json::number(f.size),
  }
  shown_waiting(src, w, station, shown)
  writing_act(
    src,
    w,
    "add",
    { "station": Json::string(station), "files": Json::array([Json::object(one)]) },
    show=fn(w) { w.state.files.set(w.state.files.get() + [Json::object(shown)]) },
    moves=true,
  )
}

///|
/// Whether the already-cached chat head for draft `key` on `station` currently reports the station offline (peeking
/// `chat_heads` without opening a new topic subscription).
fn draft_station_offline(src : Source, key : String, station : String) -> Bool {
  let prefix = station + ":"
  guard station != "" && key.has_prefix(prefix) else { return false }
  let session = key[prefix.length():].to_owned()
  guard session != "" else { return false }
  let head_key = chat_inputs_key({ station, session, title: "", station_name: "" })
  match chat_heads.kept.get(head_key) {
    Some(entries) => {
      for e in entries {
        if physical_equal(e.source, src) {
          return @signals.untracked(fn() { e.value.get().0.map_or(false, fn(h) { h.offline }) })
        }
      }
      false
    }
    None => false
  }
}

///|
/// A file as the page shows it until the core has it: a new chat's or a down station's waits locally, nothing going up
/// yet (composer.ts `waits`).
fn shown_waiting(src : Source, w : Writing, station : String, shown : Map[String, Json]) -> Unit {
  if w.key.has_prefix("new:") || draft_station_offline(src, w.key, station) {
    shown["waits"] = Json::boolean(true)
  }
}

///|
/// A file the system picked (or shared into the app) into the draft: held by the host (writing_add_held), or its bytes
/// (writing_add).
pub fn writing_add_picked(src : Source, w : Writing, station : String, f : @hostapi.Picked) -> Unit {
  if f.held != 0 {
    writing_add_held(src, w, station, f)
  } else {
    writing_add(src, w, station, f.name, f.bytes, still=f.src)
  }
}

///|
/// The host's picture of a file picked (@hostapi.Picked.src: an image's, a video's still), what its tile and its
/// message show while it is this device's: "" for a file of any other kind, which shows as a file's card.
pub fn host_picture(name : String, src : String) -> String {
  match preview_kind(name) {
    (Some(KImage | KVideo), _, _) => src
    _ => ""
  }
}


///|
/// The station files' picker (＋ → Station 文件) put up for draft `key` (`src` what it reads the stations by): sfdesk's
/// station_files_pick; what is ticked there comes into the draft as files_into does.
// kept across runs: what the app says once as it starts
pub let station_files_asked : Ref[(Source, String) -> Unit] = Ref(fn(_, _) {  })

///|
/// A folder to choose on a station (sfdesk drive_dialogs.mbt's picker, folder_pick_asked): its panel's `title` and what it
/// says under it (`note`, "" nothing), the `stations` it can be chosen on and the one it starts on (`station`), the
/// folder it starts in there (`at`, "" the station's home); its button's words given the name of the folder shown
/// (`action`), whether that folder is taken already (`taken`, given the station and its path: the button disabled,
/// `taken_words` its words then); what a folder chosen does (`pick`, given its station, its path, its name, and what
/// closes the picker).
pub(all) struct FolderPick {
  title : String
  note : String
  stations : Array[StationChoice]
  station : String
  at : String
  action : (String) -> String
  taken : (String, String) -> Bool
  taken_words : String
  pick : (String, String, String, () -> Unit) -> Unit
}

///|
/// The folder picker put up (`src` what it asks the stations by), a step further in from the panel that asked for it
/// as that one closes for it: sfdesk's folder_pick (浏览文件夹 of a preset's folders, sfpages presets.mbt).
// kept across runs: what the app says once as it starts
pub let folder_pick_asked : Ref[(Source, FolderPick) -> Unit] = Ref(fn(_, _) {  })

///|
/// A key that is the page's (Space's composer.focus) at moment `at`: the page brought over first where the tape (中屏)
/// has it behind the sidebar (sfdesk's tape_page_for_key), as the old page's own key did; nothing elsewhere.
// kept across runs: what the app says once as it starts
pub let page_for_key : Ref[(Double) -> Unit] = Ref(fn(_) {  })

///|
/// Chat `r`'s services and jobs put up (an agent's card's jobs pressed, sfpages' agent_card_node), the window's width
/// given (what its screen is of): the screen's (sfapp's: the desktop's popover, the phone's panel).
// kept across runs: what the app says once as it starts
pub let chat_jobs_open : Ref[(Source, ChatRef, Double) -> Unit] = Ref(fn(_, _, _) {  })

///|
/// Files and folders dragged in from where they are (a station's files: `ref` with its station, its name and path, a
/// folder or not; `drive` where it is in that station's drive), named by their path unless this chat takes files
/// dragged in as files (the core's `composer.add`, nothing of them going up yet).
pub fn writing_drop(src : Source, d : Writing, station : String, dropped : Array[Json], as_files : Bool) -> Unit {
  let files = dropped.map(fn(x) {
    writing_n.val += 1
    let v = Some(x)
    let r = match field(v, "ref") {
      Some(Object(m)) => m.copy()
      _ => {}
    }
    r["mode"] = Json::string(if as_files && !flag(Some(Json::object(r)), "dir") { "file" } else { "path" })
    let one : Map[String, Json] = {
      "id": Json::string("f" + upload_id(d.key + "\u{1}" + text(v, "name"), writing_n.val)),
      "name": Json::string(text(v, "name")),
      "size": Json::number(number(v, "size")),
      "ref": Json::object(r),
    }
    match field(v, "drive") {
      Some(Object(_) as dr) => one["drive"] = dr
      _ => ()
    }
    Json::object(one)
  })
  writing_act(src, d, "add", { "station": Json::string(station), "files": Json::array(files) }, moves=true, show=fn(d) {
    d.state.files.set(d.state.files.get() + files)
  })
}

///|
/// A file dragged in, named by its path or sent as a file (`composer.mode`).
pub fn writing_mode(src : Source, w : Writing, id : String, mode : String) -> Unit {
  writing_act(src, w, "mode", { "id": Json::string(id), "mode": Json::string(mode) })
}

///|
/// A file out of the draft (`composer.remove`), its picture let go.
pub fn writing_remove(src : Source, w : Writing, id : String) -> Unit {
  writing_picture_drop(id)
  writing_went.remove(id)
  writing_unseen.remove(id)
  writing_seeds.remove(id)
  writing_act(src, w, "remove", { "id": Json::string(id) }, moves=true, show=fn(w) {
    w.state.files.set(w.state.files.get().filter(fn(f) { text(Some(f), "id") != id }))
  })
}

///|
/// A file that failed to go up, sent up again (`composer.retry`).
pub fn writing_retry(src : Source, w : Writing, id : String) -> Unit {
  writing_act(src, w, "retry", { "id": Json::string(id) })
}

///|
/// A passage quoted (its `author`, `text`, its message's `ts` and `role`), its comment line asking for the focus while
/// nothing is said of it (a mark's quote comes with what its note said: written, it asks for nothing); with
/// its picture: an image of a message (`file`: it goes again with the message as the station has it, by `quoted-<id>`),
/// or a mark's screenshot (`picture`: the station it goes up to, its name and bytes).
pub fn writing_quote(src : Source, w : Writing, quote : Json, file? : Json, picture? : (String, String, Bytes)) -> Unit {
  writing_n.val += 1
  let id = "q" + writing_n.val.to_string()
  let ask = text(Some(quote), "comment") == ""
  let p : Map[String, Json] = { "id": Json::string(id), "quote": quote, "focus": Json::boolean(ask) }
  match file {
    Some(f) => {
      p["attachment"] = f
      p["fileId"] = Json::string("quoted-" + id)
    }
    None => ()
  }
  // (shown at once as the core will have it (composer.ts `quote`, `quoteOf`): the quote, by its id, with what is said
  // of it)
  let shown : Map[String, Json] = match quote {
    Object(m) => m.copy()
    _ => {}
  }
  shown["id"] = Json::string(id)
  if !shown.contains("comment") {
    shown["comment"] = Json::string("")
  }
  writing_act(src, w, "quote", p, moves=true, show=fn(w) {
    let quotes = w.state.quotes.get()
    let mut had = false
    for i in 0..<quotes.length() {
      if text(Some(quotes[i]), "id") == id {
        had = true
        break
      }
    }
    if !had {
      w.state.quotes.set(quotes + [Json::object(shown)])
    }
    if ask {
      w.state.focus.set(id)
    }
  })
  match picture {
    Some((station, name, bytes)) => writing_add(src, w, station, name, bytes, quote=id)
    None => ()
  }
}

///|
/// Its files and its quotes' own pictures (the core's composer keeps both among its files; its message has both among
/// its own).
pub fn writing_files(w : Writing) -> Array[Json] {
  w.files.get() + w.quotes.get().filter_map(fn(q) { field(Some(q), "own") })
}

///|
/// What is said about a quote (`composer.comment`), the page's at once as the words are.
pub fn writing_comment(src : Source, w : Writing, id : String, words : String) -> Unit {
  writing_act(src, w, "comment", { "id": Json::string(id), "comment": Json::string(words) }, show=fn(w) {
    w.state.quotes.set(w.state.quotes.get().map(fn(q) {
      match q {
        Object(m) if text(Some(q), "id") == id => {
          let said = m.copy()
          said["comment"] = Json::string(words)
          Json::object(said)
        }
        _ => q
      }
    }))
  })
}

///|
/// A quote let go (`composer.unquote`), its picture with it.
pub fn writing_unquote(src : Source, w : Writing, id : String) -> Unit {
  let quotes = w.state.quotes.get()
  let mut quote : Json? = None
  for i in 0..<quotes.length() {
    if text(Some(quotes[i]), "id") == id {
      quote = Some(quotes[i])
      break
    }
  }
  match quote {
    Some(q) => {
      let own = text(field(Some(q), "own"), "id")
      writing_picture_drop(own)
      writing_went.remove(own)
    }
    None => ()
  }
  writing_act(src, w, "unquote", { "id": Json::string(id) }, moves=true, show=fn(w) {
    w.state.quotes.set(w.state.quotes.get().filter(fn(q) { text(Some(q), "id") != id }))
    if w.state.focus.get() == id {
      w.state.focus.set("")
    }
  })
}

///|
/// A quote's comment line has the focus it asked for (`composer.focused`).
pub fn writing_focused(src : Source, w : Writing) -> Unit {
  writing_act(src, w, "focused", {}, show=fn(w) { w.state.focus.set("") })
}

///|
/// What went wrong said in the draft, or no longer (`composer.error`).
pub fn writing_error(src : Source, w : Writing, error : String) -> Unit {
  writing_act(src, w, "error", { "error": if error == "" { Json::null() } else { Json::string(error) } }, show=fn(w) {
    w.state.error.set(error)
  })
}

///|
/// A new chat being made for the message, or no longer (`composer.starting`).
pub fn writing_starting(src : Source, w : Writing, on : Bool) -> Unit {
  writing_act(src, w, "starting", { "starting": Json::boolean(on) }, show=fn(w) { w.state.starting.set(on) })
}

///|
/// Updates `core_sync` (and optionally `taken`) across `w` and every cached `Writing` handle for
/// `w.key` across wrapped `Source` instances (e.g. a remounted `NewChat` page after `newChat.create`
/// fails while `new_send_go` still holds the previous page's `Writing`).
fn set_core_sync_for_key(
  w : Writing,
  next : CoreSync,
  kept? : (String, Array[Json], Array[Json]),
  clear_taken? : Bool = false,
) -> Unit {
  let apply = fn(t : Writing) {
    t.state.core_sync = next
    if clear_taken {
      t.taken = None
    } else if kept is Some(_) {
      t.taken = kept
    }
  }
  apply(w)
  for cached in writing_cache.val {
    if cached.key == w.key && !physical_equal(cached.value, w) {
      apply(cached.value)
    }
  }
}

///|
/// Restores a taken draft snapshot locally when nothing new has been written in `w` (syncing every
/// cached `Writing` handle for `w.key` across wrapped `Source` instances).
/// Returns true if the local draft was restored.
fn writing_restore_local(w : Writing, kept : (String, Array[Json], Array[Json])?) -> Bool {
  guard kept is Some((words, quotes, files)) else { return false }
  let apply_if_empty = fn(t : Writing) -> Bool {
    guard t.state.text.untracked().trim(chars=" \n\t").to_owned() == "" &&
      t.state.files.untracked().is_empty() &&
      t.state.quotes.untracked().is_empty() else {
      return false
    }
    t.state.text.set(words)
    t.field.set(words)
    t.state.quotes.set(quotes)
    t.state.files.set(files)
    t.state.ready.set(words.trim(chars=" \n\t").to_owned() != "" || !quotes.is_empty() || !files.is_empty())
    true
  }
  let mut restored = apply_if_empty(w)
  for cached in writing_cache.val {
    if cached.key == w.key && !physical_equal(cached.value, w) {
      if apply_if_empty(cached.value) {
        restored = true
      }
    }
  }
  restored
}

///|
/// Marks `w` (and any cached `Writing` handle for `w.key`) as needing core resync after
/// `composer.restore` failed, preserving `kept` on `taken`.
fn mark_core_desynced(w : Writing, kept : (String, Array[Json], Array[Json])?) -> Unit {
  let next = if !w.state.files.untracked().is_empty() || !w.state.quotes.untracked().is_empty() {
    NeedRestore
  } else if w.state.text.untracked().trim(chars=" \n\t").to_owned() != "" {
    NeedText
  } else {
    Synced
  }
  if next != Synced {
    match kept {
      Some(k) => set_core_sync_for_key(w, next, kept=k)
      None => set_core_sync_for_key(w, next)
    }
  }
}

///|
/// What is written taken away to be sent (`composer.take`): the draft empty at once; `done` gets what the core took,
/// as it goes (its words with the links and the paths named after them, the files that are up, the quotes, those still
/// going up), sent as it says: its files as they were when it took them, not as this page last drew them. `station`:
/// the one it goes to, where a new chat's files go up now. If `composer.take` itself fails, the local draft is
/// restored (unless something new was typed meanwhile) and `on_error` is told why. When the local draft was rescued
/// after a failed `composer.restore` (`core_sync != Synced`), monotonically resyncs the core
/// (`NeedRestore -> NeedText -> Synced`) before taking so retrying Send never dispatches an empty message or repeats
/// an already-completed restore.
pub fn writing_take(
  src : Source,
  w : Writing,
  station? : String = "",
  words? : String,
  on_error? : (String) -> Unit,
  done : (Json?) -> Unit,
) -> Unit {
  let snap = (w.state.text.get(), w.state.quotes.get(), w.state.files.get())
  w.taken = Some(snap)
  let params : Map[String, Json] = Map([])
  if station != "" {
    params["station"] = Json::string(station)
  }
  // (words of their own (a message of the composer's history sent again: composer.take's `text`): the draft's words
  // left as they are, its quotes and files alone taken with them, and alone put back)
  match words {
    Some(t) => {
      params["text"] = Json::string(t)
      writing_taken_kept.insert(w.key)
    }
    None => writing_taken_kept.remove(w.key)
  }
  let kept_words = words is Some(_)
  let clear_local = fn(w : Writing) {
    if !kept_words {
      w.state.text.set("")
      w.field.set("")
    }
    w.state.quotes.set([])
    w.state.files.set([])
    w.state.focus.set("")
    w.state.error.set("")
    // (taken with words of its own: the draft's left, ready as they are)
    w.state.ready.set(kept_words && w.state.text.untracked().trim(chars=" \n\t").to_owned() != "")
  }
  let fail_take = fn(msg : String, next_sync : CoreSync, keep_attachments : Bool) {
    if kept_words {
      // (its quotes and files back where nothing came in their place meanwhile; the draft's words never left)
      writing_taken_kept.remove(w.key)
      w.taken = None
      if keep_attachments && w.state.quotes.untracked().is_empty() && w.state.files.untracked().is_empty() {
        w.state.quotes.set(snap.1)
        w.state.files.set(snap.2)
      }
      match on_error {
        Some(f) => f(msg)
        None => ()
      }
      done(None)
      return
    }
    let restored = if keep_attachments { snap } else { (snap.0, [], []) }
    if !keep_attachments {
      // Release picture/upload state for dropped unrecoverable attachments and quotes.
      w.taken = Some(snap)
      writing_committed(w)
    }
    let has_text = restored.0.trim(chars=" \n\t").to_owned() != ""
    let eff_sync = if !keep_attachments && !has_text { Synced } else { next_sync }
    if eff_sync != Synced {
      set_core_sync_for_key(w, eff_sync, kept=restored)
    } else {
      set_core_sync_for_key(w, Synced, clear_taken=true)
    }
    writing_restore_local(w, Some(restored)) |> ignore
    match on_error {
      Some(f) => f(msg)
      None => ()
    }
    done(None)
  }
  let do_take = fn(clear_ui : Bool) {
    writing_act(
      src,
      w,
      "take",
      params,
      show=if clear_ui { clear_local } else { fn(_) {  } },
      done=fn(r) {
        match r {
          Ok(v) => done(Some(v))
          Err(e) => fail_take(text(Some(e), "message"), Synced, true)
        }
      },
    )
  }
  if w.state.core_sync != Synced {
    if src.read_only {
      toast_later(read_only_words)
      done(None)
      return
    }
    let start_sync = w.state.core_sync
    @signals.start_batch()
    w.pending.set(w.pending.get() + 1)
    clear_local(w)
    @signals.end_batch()
    let finish_sync = fn(ok : Result[Unit, String], err_sync : CoreSync, keep_attachments : Bool) {
      match ok {
        Ok(_) => {
          // Keep `pending > 0` across clearing `core_sync` and starting `composer.take` so
          // `writing_adopt` never flashes the restored text back into the cleared input field.
          @signals.start_batch()
          set_core_sync_for_key(w, Synced)
          do_take(true)
          w.pending.set(w.pending.get() - 1)
          @signals.end_batch()
        }
        Err(msg) => {
          @signals.start_batch()
          w.pending.set(w.pending.get() - 1)
          fail_take(msg, err_sync, keep_attachments)
          @signals.end_batch()
        }
      }
    }
    let sync_text_then_take = fn() {
      if snap.0 != "" {
        (src.call)(
          "composer.text",
          { "key": Json::string(w.key), "text": Json::string(snap.0) },
          fn(tr) {
            match tr {
              Ok(_) => finish_sync(Ok(()), Synced, true)
              Err(e) => finish_sync(Err(text(Some(e), "message")), NeedText, true)
            }
          },
        )
      } else {
        finish_sync(Ok(()), Synced, true)
      }
    }
    match start_sync {
      NeedRestore =>
        (src.call)(
          "composer.restore",
          { "key": Json::string(w.key), "error": Json::null(), "unlessWritten": Json::boolean(false) },
          fn(rr) {
            match rr {
              Err(e) => finish_sync(Err(text(Some(e), "message")), NeedRestore, true)
              Ok(v) =>
                if field(Some(v), "back") is Some(False) {
                  // Core lost `s.taken` (e.g. core restarted): drop unrecoverable attachments/quotes
                  // from local UI and downgrade to `NeedText` (or `Synced`) so the draft never sticks.
                  let next_sync = if snap.0.trim(chars=" \n\t").to_owned() != "" { NeedText } else { Synced }
                  finish_sync(Err(@sf.t("android-misc.core.restarted")), next_sync, false)
                } else {
                  // Core now holds the restored attachments/quotes; advance monotonically to `NeedText`
                  // so a failure in `composer.text` never re-runs `composer.restore` on the next retry.
                  set_core_sync_for_key(w, NeedText)
                  sync_text_then_take()
                }
            }
          },
        )
      NeedText => sync_text_then_take()
      Synced => finish_sync(Ok(()), Synced, true)
    }
  } else {
    do_take(true)
  }
}

///|
/// Whether the latest attachment, quote, or text change on `w` came from a user draft action (`writing_act` with
/// `moves=true`) rather than a core topic sync (`writing_adopt`).
pub fn writing_by_user(w : Writing) -> Bool {
  let u_seq = writing_user_seq.get(w.key).unwrap_or(0)
  if u_seq != w.state.seen_user_seq {
    w.state.seen_user_seq = u_seq
    w.state.moves_by_user = u_seq > 0
  }
  w.state.moves_by_user
}

///|
/// What `take` took of `w` gone for good (the message taken into its chat, or into its outbox, which sends it): the
/// bytes of its files and quotes' own pictures put up from here let go of, never to be put back. Not before: a message
/// not taken puts them back (writing_restore, writing_back_or_said). The picture each was drawn as stays for its
/// message (sent_pictures, which lets it go as it lets go of that: sent_picture_let_go).
pub fn writing_committed(w : Writing) -> Unit {
  guard w.taken is Some((_, quotes, files)) else { return }
  w.taken = None
  writing_taken_kept.remove(w.key)
  let ids = files.map(fn(f) { text(Some(f), "id") }) +
    quotes.map(fn(q) { text(field(Some(q), "own"), "id") })
  for id in ids {
    guard id != "" else { continue }
    // (a file of the draft as it is now, taken back in meanwhile, kept: what it shows is its own)
    let now = w.state.files.untracked() + w.state.quotes.untracked().filter_map(fn(q) { field(Some(q), "own") })
    let mut kept = false
    for i in 0..<now.length() {
      if text(Some(now[i]), "id") == id {
        kept = true
        break
      }
    }
    if kept {
      continue
    }
    let picture = writing_pictures.get(id)
    writing_went.remove(id)
    writing_stations.remove(id)
    writing_seeds.remove(id)
    writing_unseen.remove(id)
    writing_picture_drop(id)
    match picture {
      Some(p) => sent_picture_let_go(p)
      None => ()
    }
  }
}

///|
/// What `take` took put back (a chat that could not be made, a message never sent), saying why; with `unless_written`,
/// only while nothing new is written there (`composer.restore`).
pub fn writing_restore(src : Source, w : Writing, error : String, unless_written? : Bool = false) -> Unit {
  // (taken with words of their own: its quotes and files back after what is there, whatever is written meanwhile)
  let words_kept = writing_taken_kept.contains(w.key)
  if !words_kept &&
    unless_written &&
    (w.state.text.get().trim(chars=" \n\t").to_owned() != "" || w.state.files.get().length() > 0 || w.state.quotes.get().length() > 0) {
    return
  }
  writing_taken_kept.remove(w.key)
  let kept = w.taken
  w.taken = None
  writing_act(
    src,
    w,
    "restore",
    {
      "error": if error == "" { Json::null() } else { Json::string(error) },
      "unlessWritten": Json::boolean(unless_written),
    },
    show=fn(w) {
      match kept {
        Some((_, quotes, files)) if words_kept => {
          w.state.quotes.set(writing_joined(w.state.quotes.untracked(), quotes, fn(q) { text(Some(q), "id") }))
          w.state.files.set(writing_joined(w.state.files.untracked(), files, fn(f) { text(Some(f), "id") }))
          w.state.ready.set(
            w.state.text.untracked().trim(chars=" \n\t").to_owned() != "" ||
            !w.state.quotes.untracked().is_empty() ||
            !w.state.files.untracked().is_empty(),
          )
        }
        Some((words, quotes, files)) => {
          w.state.text.set(words)
          w.field.set(words)
          w.state.quotes.set(quotes)
          w.state.files.set(files)
          w.state.ready.set(words.trim(chars=" \n\t").to_owned() != "" || !quotes.is_empty() || !files.is_empty())
        }
        None => ()
      }
      w.state.error.set(error)
    },
    done=fn(r) {
      if r is Err(_) {
        // Core rejected `composer.restore` (e.g. `auth_stale`): keep the optimistically restored
        // local draft protected from `writing_adopt` and mark `core_sync` so retrying Send
        // resyncs the core before taking.
        mark_core_desynced(w, kept)
        if error != "" {
          toast_later(error)
        }
      }
    },
  )
}

///|
/// What `take` took of `w` put back where a message did not go, saying why (`why`), unless something new is written
/// there by now: then that stays, and why it did not go is said as a toast, so that it is never lost unsaid (a chat's
/// message refused, a new chat's first one whose chat could not be made). Whether something is written there is the
/// core's to say, as it has the draft then (what the page last drew of it may be another page's, or not yet carried
/// there): so nothing is shown before it answers, its words come back as it puts them back. If `composer.restore`
/// itself fails (e.g. `auth_stale`), restores the local backup when empty so the message is never swallowed.
pub fn writing_back_or_said(src : Source, w : Writing, why : String) -> Unit {
  let kept = w.taken
  w.taken = None
  writing_taken_kept.remove(w.key)
  writing_act(
    src,
    w,
    "restore",
    { "error": Json::string(why), "unlessWritten": Json::boolean(true) },
    done=fn(r) {
      match r {
        // (a core from before, which does not say, put it back)
        Ok(v) => if field(Some(v), "back") is Some(False) { toast_later(why) }
        Err(_) => {
          if writing_restore_local(w, kept) {
            mark_core_desynced(w, kept)
          }
          toast_later(why)
        }
      }
    },
  )
}

///|
/// What is written in `from` goes on into `to` (a new chat becoming the chat it made, or its station changed): `from`
/// left empty, and what was taken of it to be sent goes with it, put back there if it does not go (`composer.carry`).
pub fn writing_carry(src : Source, from : String, to : String) -> Unit {
  let w = writing(src, from)
  writing_act(src, w, "carry", { "to": Json::string(to) })
}

///|
/// The station a file added here went up to and its bytes, while it is in a draft (sent to another station, it goes up
/// again there).
pub fn writing_went_to(id : String) -> (String, String, Bytes)? {
  writing_went.get(id)
}

///|
/// A kept draft's picture read back from the core (`composer.picture`): its bytes kept so tapping its tile opens the
/// viewer and sending to another station puts it up there.
pub fn writing_kept(id : String, bytes : Bytes) -> Unit {
  if !writing_went.contains(id) {
    writing_went[id] = ("", "", bytes)
  }
}

///|
/// What a file is by its name's ending, for the core (a picture's size is read from its head as it goes up): "" when
/// not known.
pub fn file_type(name : String) -> String {
  let lower = name.to_lower()
  let ends = fn(e : String) { lower.has_suffix(e) }
  if ends(".png") {
    "image/png"
  } else if ends(".jpg") || ends(".jpeg") {
    "image/jpeg"
  } else if ends(".gif") {
    "image/gif"
  } else if ends(".webp") {
    "image/webp"
  } else if ends(".heic") {
    "image/heic"
  } else if ends(".mp4") || ends(".m4v") {
    "video/mp4"
  } else if ends(".mov") {
    "video/quicktime"
  } else if ends(".webm") {
    "video/webm"
  } else if ends(".ogv") {
    "video/ogg"
  } else if ends(".3gp") {
    "video/3gpp"
  } else if ends(".3g2") {
    "video/3gpp2"
  } else if ends(".pdf") {
    "application/pdf"
  } else if ends(".txt") {
    "text/plain"
  } else {
    ""
  }
}

///|
/// A file as the core gives it (Attachment), kept by `owner`'s workspace.
pub fn attachment_json(a : Attachment, owner : String) -> Json {
  let o : Map[String, Json] = {
    "name": Json::string(a.name),
    "path": Json::string(a.path),
    "size": Json::number(a.size),
  }
  if a.width > 0.0 && a.height > 0.0 {
    o["width"] = Json::number(a.width)
    o["height"] = Json::number(a.height)
  }
  if a.thumbhash != "" {
    o["thumbhash"] = Json::string(a.thumbhash)
  }
  if a.duration > 0.0 {
    o["duration"] = Json::number(a.duration)
  }
  if a.frames > 0 {
    o["frames"] = Json::number(a.frames.to_double())
  }
  if owner != "" {
    o["owner"] = Json::string(owner)
  }
  Json::object(o)
}

///|
/// A message's file quoted into a chat's draft (a picture's menu, 引用): by the draft's key, whose (`author`), the
/// message's `ts`, its role, the file as the core gives it; taken by whichever composer the draft's is, as it is next
/// drawn (its quote with the file in its card, the file going again with the message as the station has it).
pub fn quote_file_into(draft : String, author : String, ts : String, role : String, file : Json) -> Unit {
  draft_give(draft, Quoted(author, ts, role, file))
}

///|
/// Files (a 文件 row) put into a chat's message from elsewhere (the files' tab: 添加到消息, a row let go on the chat), by
/// the chat's key; taken by its composer (compose_given.mbt).
pub fn files_into(chat : String, d : Dragged) -> Unit {
  draft_give(chat, Dropped(d))
}

///|
/// Files `ds` let go on chat `chat` together (files_into's, all at once): taken into its draft as one drop.
pub fn files_into_many(chat : String, ds : Array[Dragged]) -> Unit {
  draft_give_all(chat, ds.map(fn(d) { Dropped(d) }))
}

///|
/// Whether files from this machine's Finder let go on a chat are taken by where they are (finder_dragged): where this
/// machine is a station. Elsewhere a field takes them as their paths, words.
pub fn finder_by_station() -> Bool {
  this_machine() != ""
}

///|
/// Whether files from this machine's Finder let go on a chat of workspace `ws` are taken by where they are
/// (finder_dragged): where this machine is a station of that workspace, which the chat's agent can read them from.
/// Elsewhere they are read and sent as the chat's files (picked_files_into).
pub fn finder_by_station_in(ws : String) -> Bool {
  let here = this_machine()
  here != "" && ws != "" && workspace_of(here) == ws
}

///|
/// Files from outside let go on a chat and read (@ui.files_into, @ui.Ctx::files_into), by the chat's draft's key: put
/// into its message as files picked are, the folders they were in left out (each named with a "/" at its end, empty);
/// taken by its composer (compose_given.mbt), which says where it takes no files.
pub fn picked_files_into(chat : String, files : Array[@hostapi.Picked]) -> Unit {
  let regular = files.filter(fn(f) { !f.name.has_suffix("/") })
  if !regular.is_empty() {
    draft_give(chat, Picked(regular))
  }
}

///|
/// Files from this machine's Finder let go on a chat (@ui.Ctx::paths_into), as a 文件 row of this machine's station
/// carries them: each by its station and path, for the chat's message to name so or send as a file as it takes what is
/// dragged in (prefs `dropFiles`, `dropAs`), the station reading it from where it is. None where this machine is no
/// station (finder_by_station).
pub fn finder_dragged(src : Source, paths : Array[@ui.DroppedPath]) -> Array[Dragged] {
  let station = this_machine()
  if station == "" {
    return []
  }
  let station_name = match dv_stations(src, workspace_of(station)).0 {
    Some(list) =>
      {
        let mut name = ""
        for i in 0..<list.length() {
          if list[i].station == station {
            name = list[i].name
            break
          }
        }
        name
      }
    None => ""
  }
  let station_name = if station_name != "" {
    station_name
  } else {
    match station.rev_find("/") {
      Some(i) => station.exact_view(start=i + 1).to_owned()
      None => station
    }
  }
  paths.map(fn(p) {
    let abs = if p.path.length() > 1 && p.path.has_suffix("/") {
      p.path.exact_view(end=p.path.length() - 1).to_owned()
    } else {
      p.path
    }
    // (its folder the root it is asked from: the station's own reach any folder of it, drive.ts `anywhere`)
    let (root, name) = match abs.rev_find("/") {
      Some(0) => ("/", abs.exact_view(start=1).to_owned())
      Some(i) => (abs.exact_view(end=i).to_owned(), abs.exact_view(start=i + 1).to_owned())
      None => ("", abs)
    }
    { station, station_name, root, path: name, abs, name, size: p.size, dir: p.dir }
  })
}


///|
/// The drafts (by key) something was put into from elsewhere (draft_give, compose_given.mbt) not yet taken: what takes a draft's (its composer as it is built) built again as its key comes in.
// kept across runs: emptied by writings_reset (sfbase's reset)
let drafts_given : @signals.Keyed[String] = @signals.keyed()

///|
/// Something put into the draft `key` from elsewhere: what takes it told.
pub fn draft_given(key : String) -> Unit {
  drafts_given.add(key)
}

///|
/// Whether something put into the draft `key` from elsewhere waits, read (its composer taking it).
pub fn drafts_given_read(key : String) -> Unit {
  drafts_given_now(key) |> ignore
}

///|
/// drafts_given_read's, its answer: what waits for a composer made as nodes to take it, as it comes to wait (taken,
/// files_taken lets it go, so the next comes to wait anew).
pub fn drafts_given_now(key : String) -> Bool {
  drafts_given.has(key)
}

///|
/// What a row dragged now carries, as the frame that drags it says (sfpages files_drag.mbt, sfdesk drive_tab_rows.mbt), for a composer it goes over.
// kept across runs: what the app says once as it starts
pub let drag_carried : Ref[() -> Dragged?] = Ref(fn() { None })


