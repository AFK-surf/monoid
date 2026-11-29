// The app's words: a count's, and every key in both languages (scripts/strings writes both from the catalog).

///|
test "a count's words: one, and more than one" {
  @sf.set_language(Some("en"))
  assert_eq(fill("web-pages.drive.trashed", [("n", "1")]), "Moved to the station's Trash")
  assert_eq(fill("web-pages.drive.trashed", [("n", "3")]), "3 items moved to the station's Trash")
  @sf.set_language(None)
}

///|
test "every key the app says has its words in all 5 languages (scripts/strings); a count's one (`.one`) a language's own, beside its key in zh" {
  let tables = [
    ("zh-TW", lazy_words_table(zh_tw_cache, zh_tw_packed)),
    ("en", en),
    ("ja", lazy_words_table(ja_cache, ja_packed)),
    ("ko", lazy_words_table(ko_cache, ko_packed)),
  ]
  let lacking = []
  for entry in tables {
    let (lang, tab) = entry
    for k, _ in zh {
      if !tab.contains(k) {
        lacking.push("\{lang}:\{k}")
      }
    }
    for k, _ in tab {
      let base = if k.has_suffix(".one") { Some(k.exact_view(end=k.length() - 4).to_owned()) } else { None }
      let one_of_key = match base {
        Some(b) => tab.contains(b) && zh.contains(b)
        None => false
      }
      if !zh.contains(k) && !one_of_key {
        lacking.push("\{lang}:extra:\{k}")
      }
    }
  }
  assert_eq(lacking, [])
}
