// The state and end time of the jobs asked (station/src/store/job-ends.ts `readJobsEnds`; read/pool.ts `jobsEnds`):
// what Jobs.collect and the remote tasks' expiry look up of their files' jobs, read here off the station's thread. The
// station's own read, never a device's (reader/serve.mbt routes none here).

///|
/// job-ends.ts `jobEndsReady`: job_ends holds every job (its table and its meta there, the copy complete).
fn job_ends_ready(db : @sql.Db) -> Bool raise {
  let tables = db.all(
    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('job_ends_meta','job_ends')",
    [],
  )
  if tables.length() < 2 {
    return false
  }
  let meta = db.all("SELECT complete FROM job_ends_meta WHERE id=1", [])
  match meta.get(0) {
    Some(row) =>
      match row.get("complete") {
        Some(Number(c, ..)) => c == 1.0
        _ => false
      }
    None => false
  }
}

///|
/// job-ends.ts `readJobsEnds`: `{ [id]: { state, endedAt } }` of the ids the store has, from job_ends once it holds
/// every job, from jobs until then (job-ends.ts `JOBS_ENDS`, `JOBS_ENDS_BEFORE_BACKFILL`).
pub fn jobs_ends(db : @sql.Db, args : Json) -> Json raise {
  let ids = match args.value("ids") {
    Some(Array(ids)) => ids
    _ => []
  }
  let out : Map[String, Json] = Map::new()
  if ids.is_empty() {
    return Json::object(out)
  }
  let sql = if job_ends_ready(db) {
    "SELECT id, state, ended_at FROM job_ends WHERE id IN (SELECT value FROM json_each(?1))"
  } else {
    "SELECT id, state, ended_at FROM jobs WHERE id IN (SELECT value FROM json_each(?1))"
  }
  for row in db.all(sql, [Json::string(Json::array(ids).stringify())]) {
    guard row.get("id") is Some(String(id)) else { continue }
    out[id] = {
      "state": row.get("state").unwrap_or(Json::null()),
      "endedAt": row.get("ended_at").unwrap_or(Json::null()),
    }
  }
  Json::object(out)
}
