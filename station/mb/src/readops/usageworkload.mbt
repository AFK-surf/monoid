// Read-time concurrency reconstruction (`turns` + `jobs`) and whole-machine `host_15m` bucket aggregation for
// `GET /usage/workload` (`usageWorkload`). Every SQLite query is index-bounded.

///|
let workload_quarter_ms : Int64 = 900000L

///|
let job_ended_time_pending : String = "job ended time lookup pending"

///|
fn wl_i64_field(r : Map[String, Json], name : String, fallback : Int64) -> Int64 {
  match field(r, name) {
    Number(n, ..) => n.to_int64()
    String(s) => big_of(Some(Json::string(s))) catch { _ => fallback }
    _ => fallback
  }
}

///|
fn wl_opt_i64_field(r : Map[String, Json], name : String) -> Int64? {
  match field(r, name) {
    Null => None
    Number(n, ..) => Some(n.to_int64())
    String(s) => Some(big_of(Some(Json::string(s)))) catch { _ => None }
    _ => None
  }
}

///|
fn wl_str_field(r : Map[String, Json], name : String) -> String {
  match field(r, name) {
    String(s) => s
    _ => ""
  }
}

///|
/// Parse `remote:<ws>:<station>:<session>` matching `rows.ts` `remoteWs`: `^remote:([^:/]+):[^:/]+:.+$`.
fn wl_remote_ws(session_key : String) -> String? {
  if !session_key.has_prefix("remote:") {
    return None
  }
  let rest = session_key.view(start_offset=7).to_string()
  guard rest.find(":") is Some(c1) else { return None }
  if c1 <= 0 {
    return None
  }
  let ws = rest.view(end_offset=c1).to_string()
  if ws.contains("/") {
    return None
  }
  let after_ws = rest.view(start_offset=c1 + 1).to_string()
  guard after_ws.find(":") is Some(c2) else { return None }
  if c2 <= 0 {
    return None
  }
  let st = after_ws.view(end_offset=c2).to_string()
  if st.contains("/") {
    return None
  }
  let tail = after_ws.view(start_offset=c2 + 1).to_string()
  if tail == "" {
    None
  } else {
    Some(ws)
  }
}

///|
fn wl_max64(a : Int64, b : Int64) -> Int64 {
  if a >= b { a } else { b }
}

///|
fn wl_min64(a : Int64, b : Int64) -> Int64 {
  if a <= b { a } else { b }
}

///|
fn wl_merge_intervals(spans : Array[(Int64, Int64)]) -> Array[(Int64, Int64)] {
  if spans.length() <= 1 {
    return spans
  }
  spans.sort_by((a, b) => if a.0 != b.0 { a.0.compare(b.0) } else { a.1.compare(b.1) })
  let merged : Array[(Int64, Int64)] = []
  let mut cur_s = spans[0].0
  let mut cur_e = spans[0].1
  for i = 1; i < spans.length(); i = i + 1 {
    let (s, e) = spans[i]
    if s <= cur_e {
      if e > cur_e {
        cur_e = e
      }
    } else {
      merged.push((cur_s, cur_e))
      cur_s = s
      cur_e = e
    }
  }
  merged.push((cur_s, cur_e))
  merged
}

///|
priv struct HostQuarterRow {
  cpu_last_at : Int64
  cpu_up_ms : Int64
  cpu_core_ms : Int64
  cpu_peak_milli : Int64
  mem_last_at : Int64
  mem_up_ms : Int64
  mem_kib_ms : Int64
  mem_peak_kib : Int64
}

///|
pub fn usage_workload(db : @sql.Db, args : Json) -> Json raise {
  let from_ms = big_of(args.value("from"))
  let to_ms = big_of(args.value("to"))
  let step_ms = big_of(args.value("stepMs"))
  let as_of = big_of(args.value("asOf"))
  if step_ms < workload_quarter_ms ||
    step_ms % workload_quarter_ms != 0L ||
    from_ms % workload_quarter_ms != 0L ||
    to_ms % workload_quarter_ms != 0L ||
    to_ms <= from_ms ||
    to_ms - from_ms > 35L * 86400000L ||
    (to_ms - from_ms + step_ms - 1L) / step_ms > 160L {
    raise Refused(400, "invalid workload window")
  }
  let eff_as_of = wl_max64(from_ms, wl_min64(to_ms, as_of))
  let viewer = args.value("viewer").unwrap_or(Json::null())
  let viewer_ws = match viewer.value("workspace") {
    Some(String(w)) => w
    _ => ""
  }
  let viewer_home = !(viewer.value("home") is Some(False))

  let session_vis_cache : Map[String, Bool] = {}
  let session_visible = fn(session_key : String) -> Bool raise {
    match session_vis_cache.get(session_key) {
      Some(v) => v
      None => {
        let vis = match one(db, "SELECT ws FROM sessions WHERE key = ?1", [Json::string(session_key)]) {
          Some(r) => sees_ws(viewer, field(r, "ws"))
          None => viewer_home
        }
        session_vis_cache[session_key] = vis
        vis
      }
    }
  }

  // 1. Reconstruct agent turn intervals per session, then merge per session so 1 session <= 1 concurrent agent.
  let by_session : Map[String, Array[(Int64, Int64)]] = {}
  if eff_as_of > from_ms {
    let ended_turns = db.all(
      "SELECT t.session_key, t.kind, t.started_at, t.ended_at, s.ws FROM turns t INDEXED BY turns_ended JOIN sessions s ON s.key = t.session_key WHERE t.ended_at > ?1 AND t.started_at < ?2",
      [big_param(from_ms), big_param(eff_as_of)],
    )
    for r in ended_turns {
      if !sees_ws(viewer, field(r, "ws")) {
        continue
      }
      if wl_str_field(r, "kind") == "title" {
        continue
      }
      let s0 = wl_i64_field(r, "started_at", 0L)
      let e0 = wl_i64_field(r, "ended_at", 0L)
      if e0 <= s0 {
        continue
      }
      let cs = wl_max64(from_ms, s0)
      let ce = wl_min64(eff_as_of, e0)
      if ce > cs {
        let sk = wl_str_field(r, "session_key")
        match by_session.get(sk) {
          Some(arr) => arr.push((cs, ce))
          None => by_session[sk] = [(cs, ce)]
        }
      }
    }

    let running_sessions = db.all("SELECT key, ws FROM sessions INDEXED BY sessions_running WHERE running = 1", [])
    for rs in running_sessions {
      if !sees_ws(viewer, field(rs, "ws")) {
        continue
      }
      let sk = wl_str_field(rs, "key")
      match one(
        db,
        "SELECT kind, started_at, ended_at FROM turns INDEXED BY turns_by_session WHERE session_key = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 1",
        [Json::string(sk)],
      ) {
        Some(lt) => {
          if field(lt, "ended_at") is Null && wl_str_field(lt, "kind") != "title" {
            let s0 = wl_i64_field(lt, "started_at", 0L)
            if s0 < eff_as_of {
              let cs = wl_max64(from_ms, s0)
              if eff_as_of > cs {
                match by_session.get(sk) {
                  Some(arr) => arr.push((cs, eff_as_of))
                  None => by_session[sk] = [(cs, eff_as_of)]
                }
              }
            }
          }
        }
        None => ()
      }
    }
  }

  let agent_spans : Array[(Int64, Int64)] = []
  for _, spans in by_session {
    for sp in wl_merge_intervals(spans) {
      agent_spans.push(sp)
    }
  }

  // 2. Jobs: standing count (watches + services) + running & ended compute jobs (`job` vs `task`).
  let has_ran_at = one(db, "SELECT 1 AS x FROM pragma_table_info('jobs') WHERE name = 'ran_at' LIMIT 1", []) is Some(_)
  let has_remote_runs = db.has_schema("table", "remote_runs")
  let job_spans : Array[(Int64, Int64)] = []
  let task_spans : Array[(Int64, Int64)] = []
  let mut standing_count = 0

  let job_cols = if has_ran_at {
    "id, session_key, port, state, pgid, exit_code, started_at, ended_at, restarts, watch, queued, ran_at"
  } else {
    "id, session_key, port, state, pgid, exit_code, started_at, ended_at, restarts, watch, queued, NULL AS ran_at"
  }

  let job_visible = fn(sk : String) -> (Bool, Bool) raise {
    if sk.has_prefix("remote:") {
      match wl_remote_ws(sk) {
        Some(w) => (w == viewer_ws && viewer_ws != "", true)
        None => (false, true)
      }
    } else {
      (session_visible(sk), false)
    }
  }

  let running_jobs = db.all("SELECT \{job_cols} FROM jobs INDEXED BY jobs_state WHERE state = 'running'", [])
  for j in running_jobs {
    let sk = wl_str_field(j, "session_key")
    let (vis, is_remote) = job_visible(sk)
    if !vis {
      continue
    }
    let queued = wl_i64_field(j, "queued", 0L) != 0L
    let watch = wl_i64_field(j, "watch", 0L) != 0L
    let has_port = !(field(j, "port") is Null)
    if watch || has_port {
      if !queued {
        standing_count += 1
      }
      continue
    }
    if queued || field(j, "pgid") is Null || eff_as_of <= from_ms {
      continue
    }
    let started_at = wl_i64_field(j, "started_at", 0L)
    let raw_start : Int64? = match wl_opt_i64_field(j, "ran_at") {
      Some(ra) => Some(ra)
      None => {
        if wl_i64_field(j, "restarts", 0L) != 0L {
          None
        } else if is_remote {
          let jid = wl_str_field(j, "id")
          let r_at = if has_remote_runs {
            match one(db, "SELECT at FROM remote_runs WHERE job = ?1 AND session = ?2", [Json::string(jid), Json::string(sk)]) {
              Some(rr) => wl_opt_i64_field(rr, "at")
              None => None
            }
          } else {
            None
          }
          Some(match r_at { Some(ra) => wl_max64(started_at, ra); None => started_at })
        } else {
          Some(started_at)
        }
      }
    }
    if raw_start is Some(rs) && rs < eff_as_of {
      let cs = wl_max64(from_ms, rs)
      if eff_as_of > cs {
        if is_remote {
          task_spans.push((cs, eff_as_of))
        } else {
          job_spans.push((cs, eff_as_of))
        }
      }
    }
  }

  let exited_services = db.all("SELECT session_key FROM jobs INDEXED BY jobs_up WHERE state = 'exited' AND port IS NOT NULL", [])
  for sv in exited_services {
    let sk = wl_str_field(sv, "session_key")
    let (vis, _) = job_visible(sk)
    if vis {
      standing_count += 1
    }
  }

  if eff_as_of > from_ms {
    let ended_jobs : Array[Map[String, Json]] = if db.has_schema("table", "job_ended_time_meta") &&
      db.has_schema("table", "job_ended_by_time") {
      match one(db, "SELECT complete FROM job_ended_time_meta WHERE id = 1", []) {
        Some(m) if wl_i64_field(m, "complete", 0L) == 1L => {
          let jcols = if has_ran_at {
            "j.id, j.session_key, j.port, j.state, j.exit_code, j.started_at, j.ended_at, j.restarts, j.watch, j.ran_at"
          } else {
            "j.id, j.session_key, j.port, j.state, j.exit_code, j.started_at, j.ended_at, j.restarts, j.watch, NULL AS ran_at"
          }
          db.all(
            "SELECT \{jcols} FROM job_ended_by_time e CROSS JOIN jobs j ON j.id = e.id WHERE e.ended_at > ?1 AND j.started_at < ?2",
            [big_param(from_ms), big_param(eff_as_of)],
          )
        }
        _ => raise Refused(503, job_ended_time_pending)
      }
    } else if one(db, "SELECT 1 AS x FROM jobs LIMIT 1 OFFSET 64", []) is Some(_) {
      raise Refused(503, job_ended_time_pending)
    } else {
      db.all(
        "SELECT \{job_cols} FROM jobs WHERE ended_at > ?1 AND started_at < ?2 LIMIT 64",
        [big_param(from_ms), big_param(eff_as_of)],
      )
    }

    for j in ended_jobs {
      let watch = wl_i64_field(j, "watch", 0L) != 0L
      let has_port = !(field(j, "port") is Null)
      if watch || has_port {
        continue
      }
      let sk = wl_str_field(j, "session_key")
      let (vis, is_remote) = job_visible(sk)
      if !vis {
        continue
      }
      guard wl_opt_i64_field(j, "ended_at") is Some(ended_at) else { continue }
      let started_at = wl_i64_field(j, "started_at", 0L)
      let raw_start : Int64? = match wl_opt_i64_field(j, "ran_at") {
        Some(ra) => if ended_at > ra { Some(ra) } else { None }
        None => {
          if wl_i64_field(j, "restarts", 0L) != 0L {
            None
          } else if is_remote {
            if !has_remote_runs {
              None
            } else {
              let jid = wl_str_field(j, "id")
              match one(db, "SELECT at FROM remote_runs WHERE job = ?1 AND session = ?2", [Json::string(jid), Json::string(sk)]) {
                Some(rr) => {
                  let st = match wl_opt_i64_field(rr, "at") {
                    Some(ra) => wl_max64(started_at, ra)
                    None => started_at
                  }
                  if ended_at > st { Some(st) } else { None }
                }
                None => None
              }
            }
          } else {
            let state = wl_str_field(j, "state")
            let has_code = !(field(j, "exit_code") is Null)
            if ended_at > started_at && (state == "exited" || has_code) {
              Some(started_at)
            } else {
              None
            }
          }
        }
      }
      if raw_start is Some(rs) {
        let cs = wl_max64(from_ms, rs)
        let ce = wl_min64(eff_as_of, ended_at)
        if ce > cs {
          if is_remote {
            task_spans.push((cs, ce))
          } else {
            job_spans.push((cs, ce))
          }
        }
      }
    }
  }

  // 3. Machine `host_15m` quarters.
  let mut host_since : Json = Json::null()
  let mut host_cpus : Int64 = 0L
  let mut host_mem_total_kib : Int64 = 0L
  let host_by_q : Map[Int64, HostQuarterRow] = {}
  if db.has_schema("table", "host_15m") {
    match one(db, "SELECT quarter FROM host_15m ORDER BY quarter ASC LIMIT 1", []) {
      Some(r) =>
        if wl_opt_i64_field(r, "quarter") is Some(q0) {
          host_since = Json::number((q0 * workload_quarter_ms).to_double())
        }
      None => ()
    }
    match one(db, "SELECT cpus, mem_total_kib FROM host_15m ORDER BY quarter DESC LIMIT 1", []) {
      Some(r) => {
        host_cpus = wl_i64_field(r, "cpus", 0L)
        host_mem_total_kib = wl_i64_field(r, "mem_total_kib", 0L)
      }
      None => ()
    }
    let q_from = from_ms / workload_quarter_ms
    let q_to = (to_ms - 1L) / workload_quarter_ms
    let hrows = db.all(
      "SELECT quarter, cpu_last_at, cpu_up_ms, cpu_core_ms, cpu_peak_milli, mem_last_at, mem_up_ms, mem_kib_ms, mem_peak_kib FROM host_15m WHERE quarter >= ?1 AND quarter <= ?2 ORDER BY quarter ASC",
      [big_param(q_from), big_param(q_to)],
    )
    for hr in hrows {
      let q = wl_i64_field(hr, "quarter", 0L)
      host_by_q[q] = {
        cpu_last_at: wl_i64_field(hr, "cpu_last_at", q * workload_quarter_ms),
        cpu_up_ms: wl_i64_field(hr, "cpu_up_ms", 0L),
        cpu_core_ms: wl_i64_field(hr, "cpu_core_ms", 0L),
        cpu_peak_milli: wl_i64_field(hr, "cpu_peak_milli", 0L),
        mem_last_at: wl_i64_field(hr, "mem_last_at", q * workload_quarter_ms),
        mem_up_ms: wl_i64_field(hr, "mem_up_ms", 0L),
        mem_kib_ms: wl_i64_field(hr, "mem_kib_ms", 0L),
        mem_peak_kib: wl_i64_field(hr, "mem_peak_kib", 0L),
      }
    }
  }

  // 4. Aggregate display buckets `[b0, b1)`.
  let buckets : Array[Json] = []
  let mut b0 = from_ms
  while b0 < to_ms {
    let b1 = wl_min64(to_ms, b0 + step_ms)
    if b0 >= eff_as_of {
      buckets.push({
        "at": Json::number(b0.to_double()),
        "end": Json::number(b1.to_double()),
        "agentAvgMilli": 0,
        "jobAvgMilli": 0,
        "taskAvgMilli": 0,
        "agentPeak": 0,
        "jobPeak": 0,
        "taskPeak": 0,
        "totalPeak": 0,
        "cpuAvgMilli": Json::null(),
        "cpuPeakMilli": Json::null(),
        "cpuComplete": false,
        "memAvgKib": Json::null(),
        "memPeakKib": Json::null(),
        "memComplete": false,
      })
      b0 = b1
      continue
    }
    let eff_b1 = wl_min64(b1, eff_as_of)
    let denom = eff_b1 - b0

    // Sweep-line events: `(at, kind, delta)` where kind 0=agent, 1=job, 2=task; delta -1 sorted before +1 at equal `at`.
    let events : Array[(Int64, Int, Int)] = []
    let mut agent_ms = 0L
    for sp in agent_spans {
      let s = wl_max64(b0, sp.0)
      let e = wl_min64(eff_b1, sp.1)
      if e > s {
        agent_ms += e - s
        events.push((s, 0, 1))
        events.push((e, 0, -1))
      }
    }
    let mut job_ms = 0L
    for sp in job_spans {
      let s = wl_max64(b0, sp.0)
      let e = wl_min64(eff_b1, sp.1)
      if e > s {
        job_ms += e - s
        events.push((s, 1, 1))
        events.push((e, 1, -1))
      }
    }
    let mut task_ms = 0L
    for sp in task_spans {
      let s = wl_max64(b0, sp.0)
      let e = wl_min64(eff_b1, sp.1)
      if e > s {
        task_ms += e - s
        events.push((s, 2, 1))
        events.push((e, 2, -1))
      }
    }
    events.sort_by((a, b) => if a.0 != b.0 { a.0.compare(b.0) } else { a.2.compare(b.2) })

    let mut cur_a = 0
    let mut cur_j = 0
    let mut cur_t = 0
    let mut peak_a = 0
    let mut peak_j = 0
    let mut peak_t = 0
    let mut peak_tot = 0
    let mut idx = 0
    while idx < events.length() {
      let t_at = events[idx].0
      while idx < events.length() && events[idx].0 == t_at {
        let (_, k, d) = events[idx]
        if k == 0 {
          cur_a += d
        } else if k == 1 {
          cur_j += d
        } else {
          cur_t += d
        }
        idx += 1
      }
      if cur_a > peak_a { peak_a = cur_a }
      if cur_j > peak_j { peak_j = cur_j }
      if cur_t > peak_t { peak_t = cur_t }
      let tot = cur_a + cur_j + cur_t
      if tot > peak_tot { peak_tot = tot }
    }

    let agent_avg_milli = (agent_ms * 1000L + denom / 2L) / denom
    let job_avg_milli = (job_ms * 1000L + denom / 2L) / denom
    let task_avg_milli = (task_ms * 1000L + denom / 2L) / denom

    let mut sum_cpu_guar = 0L
    let mut sum_cpu_obs_up = 0L
    let mut sum_cpu_core_ms = 0L
    let mut max_cpu_peak = 0L
    let mut sum_mem_guar = 0L
    let mut sum_mem_obs_up = 0L
    let mut sum_mem_kib_ms = 0L
    let mut max_mem_peak = 0L

    let q_start_idx = b0 / workload_quarter_ms
    let q_end_idx = (eff_b1 - 1L) / workload_quarter_ms
    let mut q = q_start_idx
    while q <= q_end_idx {
      let q_start = q * workload_quarter_ms
      let eff_q_end = wl_min64((q + 1L) * workload_quarter_ms, eff_as_of)
      let q_target = eff_q_end - q_start
      if q_target > 0L {
        if host_by_q.get(q) is Some(hr) {
          if hr.cpu_last_at <= eff_q_end {
            let cpu_missing = wl_max64(0L, (hr.cpu_last_at - q_start) - hr.cpu_up_ms)
            let cpu_reached = wl_max64(0L, hr.cpu_last_at - q_start)
            let cpu_guar = wl_max64(0L, cpu_reached - cpu_missing)
            let cpu_obs_up = wl_min64(hr.cpu_up_ms, cpu_reached)
            sum_cpu_guar += cpu_guar
            sum_cpu_obs_up += cpu_obs_up
            sum_cpu_core_ms += hr.cpu_core_ms
            if cpu_obs_up > 0L && hr.cpu_peak_milli > max_cpu_peak {
              max_cpu_peak = hr.cpu_peak_milli
            }
          }

          if hr.mem_last_at <= eff_q_end {
            let mem_missing = wl_max64(0L, (hr.mem_last_at - q_start) - hr.mem_up_ms)
            let mem_reached = wl_max64(0L, hr.mem_last_at - q_start)
            let mem_guar = wl_max64(0L, mem_reached - mem_missing)
            let mem_obs_up = wl_min64(hr.mem_up_ms, mem_reached)
            sum_mem_guar += mem_guar
            sum_mem_obs_up += mem_obs_up
            sum_mem_kib_ms += hr.mem_kib_ms
            if mem_obs_up > 0L && hr.mem_peak_kib > max_mem_peak {
              max_mem_peak = hr.mem_peak_kib
            }
          }
        }
      }
      q += 1L
    }

    let cpu_complete = sum_cpu_guar == denom
    let cpu_avg : Json = if sum_cpu_obs_up > 0L {
      Json::number(((sum_cpu_core_ms * 1000L + sum_cpu_obs_up / 2L) / sum_cpu_obs_up).to_double())
    } else {
      Json::null()
    }
    let cpu_peak : Json = if sum_cpu_obs_up > 0L {
      Json::number(max_cpu_peak.to_double())
    } else {
      Json::null()
    }
    let mem_complete = sum_mem_guar == denom
    let mem_avg : Json = if sum_mem_obs_up > 0L {
      Json::number(((sum_mem_kib_ms + sum_mem_obs_up / 2L) / sum_mem_obs_up).to_double())
    } else {
      Json::null()
    }
    let mem_peak : Json = if sum_mem_obs_up > 0L {
      Json::number(max_mem_peak.to_double())
    } else {
      Json::null()
    }

    buckets.push({
      "at": Json::number(b0.to_double()),
      "end": Json::number(b1.to_double()),
      "agentAvgMilli": Json::number(agent_avg_milli.to_double()),
      "jobAvgMilli": Json::number(job_avg_milli.to_double()),
      "taskAvgMilli": Json::number(task_avg_milli.to_double()),
      "agentPeak": Json::number(peak_a.to_double()),
      "jobPeak": Json::number(peak_j.to_double()),
      "taskPeak": Json::number(peak_t.to_double()),
      "totalPeak": Json::number(peak_tot.to_double()),
      "cpuAvgMilli": cpu_avg,
      "cpuPeakMilli": cpu_peak,
      "cpuComplete": Json::boolean(cpu_complete),
      "memAvgKib": mem_avg,
      "memPeakKib": mem_peak,
      "memComplete": Json::boolean(mem_complete),
    })
    b0 = b1
  }

  {
    "from": Json::number(from_ms.to_double()),
    "to": Json::number(to_ms.to_double()),
    "stepMs": Json::number(step_ms.to_double()),
    "asOf": Json::number(eff_as_of.to_double()),
    "cpus": Json::number(host_cpus.to_double()),
    "memTotalKib": Json::number(host_mem_total_kib.to_double()),
    "hostSince": host_since,
    "standingCount": Json::number(standing_count.to_double()),
    "buckets": Json::array(buckets),
  }
}
