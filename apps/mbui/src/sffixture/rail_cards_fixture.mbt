// The cards over the rail's places (the core's `railCard` view, views/rail-cards.ts) as the made-up workspace has them:
// 对话's and 用量's figures as a busy week's, 用量's offering 分享卡片.

///|
// kept across runs: put back as a fixture is made (rail_card_prefs_seed)
let rail_usage_pref : Ref[String] = Ref("")

///|
fn rail_card_prefs_seed() -> Unit {
  rail_usage_pref.val = ""
}

///|
fn rail_card_prefs_into(o : Map[String, Json]) -> Unit {
  o["railUsage"] = if rail_usage_pref.val == "" { Json::null() } else { Json::string(rail_usage_pref.val) }
}

///|
fn rail_card_prefs_set(params : Json) -> Unit {
  match field(Some(params), "railUsage") {
    Some(String(s)) => rail_usage_pref.val = s
    Some(Null) => rail_usage_pref.val = ""
    _ => ()
  }
}

///|
pub fn fixture_rail_card(params : Map[String, Json]) -> Json? {
  let place = match params.get("place") {
    Some(String(p)) => p
    _ => ""
  }
  let stat = fn(value : String, label : String, tone : String, go : String) -> Json {
    let s : Map[String, Json] = { "value": Json::string(value), "label": Json::string(label) }
    if tone != "" {
      s["tone"] = Json::string(tone)
    }
    if go != "" {
      s["go"] = Json::string(go)
    }
    Json::object(s)
  }
  match place {
    "chats" =>
      Some({
        "head": "3 个对话正在运行",
        "stats": [
          stat("2", "等你处理", "amber", "attention"),
          stat("1", "出错", "red", "attention"),
          stat("4", "未读", "", "attention"),
          stat("8", "今天归档", "", "archive"),
        ],
        "rows": [],
      })
    "usage" => {
      let mine = match params.get("mine") {
        Some(True) => true
        _ => false
      }
      let labels = ["10/20", "10/21", "10/22", "10/23", "10/24", "10/25", "10/26"]
      if mine {
        let costs = [72.0, 48.0, 35.0, 118.0, 91.0, 160.0, 124.0]
        Some({
          "head": "个人近 7 天折合 $648",
          "stats": [stat("$124", "今天", "", ""), stat("1.1 亿", "输入 token", "", "")],
          "rows": [
            { "name": "Opus 5.5", "value": "$430 · 66%" },
            { "name": "Gemini 4 Neon", "value": "$156 · 24%" },
            { "name": "GPT-6", "value": "$62 · 10%" },
          ],
          "days": Json::array(
            costs.mapi(fn(i, x) {
              Json::object({ "label": Json::string(labels[i]), "share": Json::number(x / 160.0), "today": Json::boolean(i == 6) })
            }),
          ),
          "share": true,
        })
      } else {
        let costs = [210.0, 180.0, 95.0, 330.0, 260.0, 474.0, 362.0]
        Some({
          "head": "近 7 天折合 $1,911",
          "stats": [stat("$362", "今天", "", ""), stat("3.1 亿", "输入 token", "", "")],
          "rows": [
            { "name": "Opus 5.5", "value": "$1,207 · 63%" },
            { "name": "GPT-6", "value": "$412 · 22%" },
            { "name": "Sonnet 5", "value": "$188 · 10%" },
          ],
          "days": Json::array(
            costs.mapi(fn(i, x) {
              Json::object({ "label": Json::string(labels[i]), "share": Json::number(x / 474.0), "today": Json::boolean(i == 6) })
            }),
          ),
          "share": true,
        })
      }
    }
    _ => None
  }
}
