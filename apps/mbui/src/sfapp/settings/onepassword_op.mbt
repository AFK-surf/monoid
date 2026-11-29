// App-resident 1Password integration via existing `@hostapi.passwords()` / `@hostapi.op_run`
// (macOS `apple_passwords.m` and Windows `win_passwords.c`; false on iOS, Android, Linux).
//
// Matches items from `op item list --format json` by exact title, URL host against `uri`/hosts,
// or title-contains-query (never short-title-in-query). Reads the chosen item via
// `op item get <id> --reveal --format json` and feeds it into the core's unified `password.approve`
// path with `provider: "1password"`.

///|
#derive(Eq, Debug)
pub(all) struct OpMatchedItem {
  id : String
  title : String
  vault : String
  category : String
}

///|
fn op_extract_host(uri : String) -> String {
  let mut rest = uri.trim(chars=" \t\n\r").to_owned().to_lower()
  match rest.find("://") {
    Some(i) => rest = rest.unsafe_substring(start=i + 3, end=rest.length())
    None => ()
  }
  let mut end = rest.length()
  for c in ["/", "?", "#", ":"] {
    match rest.find(c) {
      Some(i) => if i < end { end = i }
      None => ()
    }
  }
  rest.unsafe_substring(start=0, end=end)
}

///|
/// First usable host from `uri` or `hosts` (for Android `autofill_ask(host)` and 1Password matching).
pub fn op_target_host(uri : String, hosts : Array[String]) -> String {
  let u = op_extract_host(uri)
  if u != "" {
    return u
  }
  for h in hosts {
    let lh = op_extract_host(h)
    if lh != "" && !lh.has_prefix("*.") {
      return lh
    }
  }
  ""
}

///|
/// Match items from `op item list --format json` against `query`, `uri`, and `hosts`.
/// Ranking: (1) exact title match, (2) URL host match, (3) title contains query.
/// Short titles (like "Git") never match a longer query (like "GitHub Deploy Token").
pub fn op_match_items(
  listed_json : String,
  query : String,
  uri : String,
  hosts : Array[String],
) -> Array[OpMatchedItem] {
  let v = @json.parse(listed_json) catch { _ => return [] }
  guard v is Array(items) else { return [] }
  let q = query.trim(chars=" \t\n\r").to_owned().to_lower()
  let target_hosts : Array[String] = []
  let uri_host = op_extract_host(uri)
  if uri_host != "" {
    target_hosts.push(uri_host)
  }
  for h in hosts {
    let lh = op_extract_host(h)
    if lh != "" && !target_hosts.contains(lh) {
      target_hosts.push(lh)
    }
  }
  let exact : Array[OpMatchedItem] = []
  let by_host : Array[OpMatchedItem] = []
  let by_title : Array[OpMatchedItem] = []
  for it in items {
    guard it is Object(o) else { continue }
    let str = fn(k : String) {
      match o.get(k) {
        Some(String(s)) => s
        _ => ""
      }
    }
    let id = str("id")
    let title = str("title")
    if id == "" || title == "" {
      continue
    }
    let vault = match o.get("vault") {
      Some(Object(vo)) =>
        match vo.get("name") {
          Some(String(s)) if s != "" => s
          _ =>
            match vo.get("id") {
              Some(String(s)) => s
              _ => ""
            }
        }
      _ => ""
    }
    let category = str("category")
    let lt = title.to_lower()
    let is_exact = q != "" && lt == q
    let is_title_contains = q != "" && lt.contains(q)
    let mut host_hit = false
    if !target_hosts.is_empty() {
      match o.get("urls") {
        Some(Array(us)) =>
          for u in us {
            match u {
              Object(uo) =>
                match uo.get("href") {
                  Some(String(href)) =>
                    for th in target_hosts {
                      if @hostapi.login_for_host(href, th) {
                        host_hit = true
                      }
                    }
                  _ => ()
                }
              _ => ()
            }
          }
        _ => ()
      }
    }
    let item : OpMatchedItem = { id, title, vault, category }
    if is_exact {
      exact.push(item)
    } else if host_hit {
      by_host.push(item)
    } else if is_title_contains {
      by_title.push(item)
    }
  }
  for m in by_host {
    exact.push(m)
  }
  for m in by_title {
    exact.push(m)
  }
  exact
}

///|
/// Extract `(value, username, password, private_key)` from `op item get <id> --reveal --format json`
/// (or `--fields ... --format json`).
pub fn op_extract_secret(item_json : String, kind : String) -> (String, String, String, String) {
  let v = @json.parse(item_json) catch { _ => return ("", "", "", "") }
  let fields = match v {
    Array(a) => a
    Object(o) as one =>
      match o.get("fields") {
        Some(Array(a)) => a
        _ => [one]
      }
    _ => []
  }
  let mut value = ""
  let mut username = ""
  let mut password = ""
  let mut private_key = ""
  for f in fields {
    guard f is Object(o) else { continue }
    let str = fn(k : String) {
      match o.get(k) {
        Some(String(s)) => s
        _ => ""
      }
    }
    let val = str("value")
    if val == "" {
      continue
    }
    let id = str("id").to_lower()
    let label = str("label").to_lower()
    let purpose = str("purpose").to_lower()
    let ftype = str("type").to_lower()
    let what = purpose + " " + label + " " + id
    if ftype == "sshkey" || what.contains("private key") || what.contains("private_key") {
      if private_key == "" {
        private_key = val
      }
    } else if purpose == "username" || what.contains("username") {
      if username == "" {
        username = val
      }
    } else if purpose == "password" || what.contains("password") {
      if password == "" {
        password = val
      }
    } else if ftype == "concealed" || what.contains("credential") || what.contains("token") || what.contains("api key") || what.contains("secret") {
      if value == "" {
        value = val
      }
    }
  }
  if kind == "ssh_key" {
    ("", "", "", if private_key != "" { private_key } else { value })
  } else if kind == "login" {
    ("", username, if password != "" { password } else { value }, "")
  } else {
    (if value != "" { value } else { password }, "", "", "")
  }
}

///|
/// Start `op item list --format json` via the host's windowless 1Password runner.
pub fn op_start_list() -> @hostapi.OpRun? {
  if !@hostapi.passwords() {
    return None
  }
  @hostapi.op_run(["item", "list", "--format", "json"])
}

///|
/// Start `op item get <id> --reveal --format json` via the host's windowless 1Password runner.
pub fn op_start_get(id : String, vault : String) -> @hostapi.OpRun? {
  if !@hostapi.passwords() || id == "" {
    return None
  }
  let args : Array[String] = ["item", "get", id, "--reveal", "--format", "json"]
  if vault != "" {
    args.push("--vault")
    args.push(vault)
  }
  @hostapi.op_run(args)
}

///|
/// Check whether 1Password CLI is installed and signed in via `op whoami --format json`.
pub fn op_start_whoami() -> @hostapi.OpRun? {
  if !@hostapi.passwords() {
    return None
  }
  @hostapi.op_run(["whoami", "--format", "json"])
}
