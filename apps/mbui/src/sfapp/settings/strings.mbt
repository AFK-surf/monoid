// The words of the settings: the catalog's (client/i18n/catalog), in Chinese (`zh`), Traditional Chinese (`zh-TW`),
// English (`en`), Japanese (`ja`), and Korean (`ko`), written by scripts/strings for the keys words.txt says;
// `{name}` put in by `fill`.

///|
// kept across runs: a table, built once from zh_tw_packed on first read and never written
let zh_tw_cache : Ref[Map[String, String]?] = Ref(None)

///|
// kept across runs: a table, built once from ja_packed on first read and never written
let ja_cache : Ref[Map[String, String]?] = Ref(None)

///|
// kept across runs: a table, built once from ko_packed on first read and never written
let ko_cache : Ref[Map[String, String]?] = Ref(None)

///|
fn lazy_words_table(cache : Ref[Map[String, String]?], packed : String) -> Map[String, String] {
  match cache.val {
    Some(m) => m
    None => {
      let m : Map[String, String] = Map([])
      for entry in packed.split("\u{1e}") {
        if entry.is_empty() {
          continue
        }
        let parts = entry.split("\u{1f}").collect()
        if parts.length() >= 2 {
          m[parts[0].to_owned()] = parts[1].to_owned()
        }
      }
      cache.val = Some(m)
      m
    }
  }
}

///|
fn lookup_in(table : Map[String, String], key : String, args : Array[(String, String)]) -> String? {
  if args.iter().any(fn(a) { a.0 == "n" && a.1 == "1" }) && table.get(key + ".one") is Some(one) {
    return Some(one)
  }
  table.get(key)
}

///|
fn localized(key : String, args? : Array[(String, String)] = []) -> String? {
  match @sf.language() {
    "en" => lookup_in(en, key, args)
    "zh-TW" => lookup_in(lazy_words_table(zh_tw_cache, zh_tw_packed), key, args)
    "ja" =>
      match lookup_in(lazy_words_table(ja_cache, ja_packed), key, args) {
        Some(s) => Some(s)
        None => lookup_in(en, key, args)
      }
    "ko" =>
      match lookup_in(lazy_words_table(ko_cache, ko_packed), key, args) {
        Some(s) => Some(s)
        None => lookup_in(en, key, args)
      }
    _ => None
  }
}

///|
/// The words for `key`.
fn tr(key : String) -> String {
  match localized(key) {
    Some(s) => s
    None => zh.get(key).unwrap_or(key)
  }
}

///|
/// The words for `key` with `{name}`s put in.
fn fill(key : String, args : Array[(String, String)]) -> String {
  let mut s = match localized(key, args~) {
    Some(w) => w
    None => tr(key)
  }
  for a in args {
    s = s.replace_all(old="{" + a.0 + "}", new=a.1)
  }
  s
}

///|
/// The words for `key` with `{name}`s put in, as runs: its `{name}` (an item's name) in `named`'s run, set apart from
/// the words around it by how it looks rather than by quotes, the rest in `words`'s.
fn fill_named(
  key : String,
  args : Array[(String, String)],
  named : (String) -> @ui.Run,
  words : (String) -> @ui.Run,
) -> Array[@ui.Run] {
  let mut s = match localized(key, args~) {
    Some(w) => w
    None => tr(key)
  }
  let mut name = ""
  for a in args {
    if a.0 == "name" {
      name = a.1
    } else {
      s = s.replace_all(old="{" + a.0 + "}", new=a.1)
    }
  }
  let runs : Array[@ui.Run] = []
  let parts = s.split("{name}").collect()
  for i, p in parts {
    if i > 0 {
      runs.push(named(name))
    }
    if p.length() > 0 {
      runs.push(words(p.to_owned()))
    }
  }
  runs
}

///|
/// The words for `key` from these tables (`args` choosing a count's of one), None for a key they have none for: what
/// the app's own words fall back to (src/sfbase/strings.mbt), so a key of these pages said elsewhere (the desktop's
/// pages, src/sfdesk, src/sfpages) is said once, here.
pub fn said(key : String, args : Array[(String, String)]) -> String? {
  match localized(key, args~) {
    Some(s) => Some(s)
    None => lookup_in(zh, key, args)
  }
}
