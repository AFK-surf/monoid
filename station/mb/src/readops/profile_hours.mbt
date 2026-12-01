// Profile quota hours, 15m spend rollups, and generation speed quarters for `GET /profiles/pace`
// (`station/src/store/profile-hours.ts` `readProfileHours`; `read/pool.ts` `profileHours`), read off the station's
// main thread. The station's own read, never a device's (`reader/serve.mbt` routes none here).

///|
const QUOTA_HOURS_READ_SQL : String =
  #|WITH RECURSIVE profiles(profile) AS (
  #|  SELECT MIN(profile) FROM profile_quota_hours
  #|  UNION ALL
  #|  SELECT (SELECT MIN(profile) FROM profile_quota_hours WHERE profile > p.profile) FROM profiles p WHERE p.profile IS NOT NULL
  #|)
  #|SELECT q.profile, q.hour, q.at, q.windows_json
  #|FROM profiles p CROSS JOIN profile_quota_hours q
  #|WHERE p.profile IS NOT NULL AND q.profile = p.profile AND q.hour >= ?1

///|
const SPEND_HOURS_READ_SQL : String =
  #|SELECT (CASE WHEN u.quarter >= 0 THEN u.quarter / 4 ELSE (u.quarter - 3) / 4 END) AS hour,
  #|  u.profile, u.runtime, u.model, u.fast,
  #|  SUM(u.calls) AS calls, SUM(u.input) AS input, SUM(u.cache_read) AS cache_read,
  #|  SUM(u.cache_write) AS cache_write, SUM(u.cache_write_long) AS cache_write_long, SUM(u.output) AS output,
  #|  SUM(u.gen_ms) AS gen_ms, SUM(u.gen_output) AS gen_output
  #|FROM usage_scope_totals s CROSS JOIN usage_15m u
  #|WHERE u.scope = s.scope AND u.quarter >= ?1 AND u.profile <> '' AND u.calls > 0
  #|GROUP BY 1, 2, 3, 4, 5
  #|ORDER BY u.profile, hour

///|
const SPEED_QUARTERS_READ_SQL : String =
  #|SELECT u.quarter, u.profile, u.model, SUM(u.gen_ms) AS gen_ms, SUM(u.gen_output) AS gen_output
  #|FROM usage_scope_totals s CROSS JOIN usage_15m u
  #|WHERE u.scope = s.scope AND u.quarter >= ?1 AND u.profile <> '' AND u.model <> '' AND u.gen_ms > 0
  #|GROUP BY 1, 2, 3
  #|ORDER BY u.quarter, u.profile, u.model

///|
fn int_arg(args : Json, key : String) -> Int64? {
  match args.value(key) {
    Some(Number(n, ..)) =>
      if n.is_nan() || n.is_inf() {
        None
      } else {
        Some(n.to_int64())
      }
    _ => None
  }
}

///|
fn parse_windows(v : Json?) -> Json {
  match v {
    Some(String(s)) =>
      match (@json.parse(s) catch { _ => Json::array([]) }) {
        Array(_) as arr => arr
        _ => Json::array([])
      }
    _ => Json::array([])
  }
}

///|
fn row_int64(row : Map[String, Json], key : String) -> Int64 {
  match row.get(key) {
    Some(Number(n, ..)) => n.to_int64()
    _ => 0L
  }
}

///|
fn quota_row_of(row : Map[String, Json]) -> (String, Int64, Json) {
  let profile = match row.get("profile") {
    Some(String(s)) => s
    _ => ""
  }
  let hour = row_int64(row, "hour")
  let item : Map[String, Json] = Map::new()
  item["profile"] = row.get("profile").unwrap_or(Json::string(""))
  item["hour"] = row.get("hour").unwrap_or(Json::number(0.0))
  item["at"] = row.get("at").unwrap_or(Json::number(0.0))
  item["windows"] = parse_windows(row.get("windows_json"))
  (profile, hour, Json::object(item))
}

///|
fn sort_quota_items(items : Array[(String, Int64, Json)]) -> Array[Json] {
  let mut ordered = true
  for i in 1..<items.length() {
    let a = items[i - 1]
    let b = items[i]
    let cmp = @jsjson.js_compare(a.0, b.0)
    if cmp > 0 || (cmp == 0 && a.1 > b.1) {
      ordered = false
      break
    }
  }
  if !ordered {
    items.sort_by((a, b) => {
      let cmp = @jsjson.js_compare(a.0, b.0)
      if cmp != 0 {
        cmp
      } else if a.1 < b.1 {
        -1
      } else if a.1 > b.1 {
        1
      } else {
        0
      }
    })
  }
  let out : Array[Json] = Array::new(capacity=items.length())
  for item in items {
    out.push(item.2)
  }
  out
}

///|
/// `profile-hours.ts` `readProfileHours`: reads requested `quotas`, `spend`, and `speed` slices in one snapshot.
pub fn profile_hours(db : @sql.Db, args : Json) -> Json raise {
  let out : Map[String, Json] = Map::new()
  match int_arg(args, "quotaFromHour") {
    Some(from_hour) => {
      let items : Array[(String, Int64, Json)] = []
      for row in db.all(QUOTA_HOURS_READ_SQL, [
        Json::number(from_hour.to_double()),
      ]) {
        items.push(quota_row_of(row))
      }
      out["quotas"] = Json::array(sort_quota_items(items))
    }
    None => ()
  }
  match int_arg(args, "spendFromHour") {
    Some(from_hour) => {
      let from_quarter = from_hour * 4L
      let rows = db.all(SPEND_HOURS_READ_SQL, [
        Json::number(from_quarter.to_double()),
      ])
      let spend : Array[Json] = Array::new(capacity=rows.length())
      for row in rows {
        let model = match row.get("model") {
          Some(String("")) | None | Some(Null) => Json::null()
          Some(v) => v
        }
        let fast = match row.get("fast") {
          Some(Number(n, ..)) => n == 1.0
          _ => false
        }
        let item : Map[String, Json] = Map::new()
        item["hour"] = row.get("hour").unwrap_or(Json::number(0.0))
        item["profile"] = row.get("profile").unwrap_or(Json::string(""))
        item["runtime"] = row.get("runtime").unwrap_or(Json::string(""))
        item["model"] = model
        item["fast"] = Json::boolean(fast)
        item["calls"] = row.get("calls").unwrap_or(Json::number(0.0))
        item["input"] = row.get("input").unwrap_or(Json::number(0.0))
        item["cacheRead"] = row.get("cache_read").unwrap_or(Json::number(0.0))
        item["cacheWrite"] = row.get("cache_write").unwrap_or(Json::number(0.0))
        item["cacheWriteLong"] = row
          .get("cache_write_long")
          .unwrap_or(Json::number(0.0))
        item["output"] = row.get("output").unwrap_or(Json::number(0.0))
        item["genMs"] = row.get("gen_ms").unwrap_or(Json::number(0.0))
        item["genOutput"] = row.get("gen_output").unwrap_or(Json::number(0.0))
        spend.push(Json::object(item))
      }
      out["spend"] = Json::array(spend)
    }
    None => ()
  }
  match int_arg(args, "speedFromQuarter") {
    Some(from_quarter) => {
      let rows = db.all(SPEED_QUARTERS_READ_SQL, [
        Json::number(from_quarter.to_double()),
      ])
      let speed : Array[Json] = Array::new(capacity=rows.length())
      for row in rows {
        let item : Map[String, Json] = Map::new()
        item["quarter"] = row.get("quarter").unwrap_or(Json::number(0.0))
        item["profile"] = row.get("profile").unwrap_or(Json::string(""))
        item["model"] = row.get("model").unwrap_or(Json::string(""))
        item["genMs"] = row.get("gen_ms").unwrap_or(Json::number(0.0))
        item["genOutput"] = row.get("gen_output").unwrap_or(Json::number(0.0))
        speed.push(Json::object(item))
      }
      out["speed"] = Json::array(speed)
    }
    None => ()
  }
  Json::object(out)
}
