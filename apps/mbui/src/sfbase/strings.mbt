// The app's words: the catalog's (client/i18n/catalog), in Chinese (`zh`), Traditional Chinese (`zh-TW`), English
// (`en`), Japanese (`ja`), and Korean (`ko`) (@sf.language: the core's `lang`, else the device's), written by
// scripts/strings for the keys words.txt says. A word the app says is a key added to words.txt and the script run,
// its words in the catalog, never copied here. `{name}` is put in by `fill`.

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
/// `key`'s words in the active non-Simplified-Chinese language (@sf.language), a count's of one (`n` 1) its `.one`;
/// None in Simplified Chinese, or for a key it has no words for.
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
/// `key`'s words in English when that is the language (@sf.language: strings_en.mbt, scripts/strings), a count's of one
/// (`n` 1) its `.one`, as Android's I18n.kt chooses; None in other languages, or for a key it has no words for.
pub fn english(key : String, args? : Array[(String, String)] = []) -> String? {
  if @sf.language() != "en" {
    return None
  }
  lookup_in(en, key, args)
}

///|
/// The words for `key` with `{name}`s put in from `args`.
pub fn tr(key : String, args? : Array[(String, String)] = []) -> String {
  let mut s = match localized(key, args~) {
    Some(s) => s
    None =>
      // (the settings' own words: the desktop's settings pages say them too, in the current language first)
      match @settings.said(key, args) {
        Some(s) => s
        None => lookup_in(zh, key, args).unwrap_or(key)
      }
  }
  // (another product's cloud: its name for still.fail's)
  s = @sf.branded(s)
  for a in args {
    s = s.replace_all(old="{" + a.0 + "}", new=a.1)
  }
  s
}

///|
/// The words for `key` with `{name}`s put in (tr's, as @sf.set_words is told).
pub fn fill(key : String, args : Array[(String, String)]) -> String {
  tr(key, args~)
}
