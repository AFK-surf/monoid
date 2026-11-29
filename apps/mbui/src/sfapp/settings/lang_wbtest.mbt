///|
test "every word of the settings' table has all 5 languages (scripts/strings)" {
  let tables = [
    ("zh-TW", lazy_words_table(zh_tw_cache, zh_tw_packed)),
    ("en", en),
    ("ja", lazy_words_table(ja_cache, ja_packed)),
    ("ko", lazy_words_table(ko_cache, ko_packed)),
  ]
  let lacking = []
  for entry in tables {
    let (lang, tab) = entry
    for k in zh.keys() {
      if k.contains(".") && !tab.contains(k) {
        lacking.push("\{lang}:\{k}")
      }
    }
  }
  assert_eq(lacking, [])
}
