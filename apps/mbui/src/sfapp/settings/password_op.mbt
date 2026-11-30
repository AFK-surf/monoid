// What a password_use card asks of 1Password (`op`, @hostapi.op_run: macOS and Windows) and what it takes from its
// answers: the items its request names (by site or by title), and the one picked's secret, given to
// `password.approve` as `provider: "1password"` (the core seals it to the request as it does Bitwarden's). Pure here,
// so it is tested without a host; the card (password_ask_node.mbt) runs `op` and follows its steps.

///|
/// An item of 1Password a request may mean: its id there, its title, its account (logins), its vault id and category.
#derive(Eq, Debug)
pub(all) struct OpItem {
  id : String
  title : String
  username : String
  vault : String
  category : String
}

///|
/// What an item of 1Password gave for a request, as `password.approve` takes it (each "" where not given).
#derive(Eq, Debug)
pub(all) struct OpSecret {
  username : String
  password : String
  value : String
  private_key : String
}

///|
/// The host a request's `uri` names (`https://api.github.com/x` → api.github.com, `192.168.1.1:80` → 192.168.1.1), ""
/// for none.
pub fn op_host_of(uri : String) -> String {
  let mut rest = uri.trim(chars=" ").to_owned().to_lower()
  match rest.find("://") {
    Some(i) => rest = rest.exact_view(start=i + 3).to_owned()
    None => ()
  }
  match rest.find("@") {
    Some(i) => rest = rest.exact_view(start=i + 1).to_owned()
    None => ()
  }
  let mut end = rest.length()
  for c in ["/", "?", "#", ":"] {
    match rest.find(c) {
      Some(i) => if i < end { end = i }
      None => ()
    }
  }
  rest.exact_view(end=end).to_owned()
}

///|
/// `op item list --format json`: every item (titles, sites, accounts; never a secret).
pub fn op_list_args() -> Array[String] {
  ["item", "list", "--format", "json"]
}

///|
/// `op item get <id> --reveal --format json`: the whole item, its secrets with it.
pub fn op_get_args(item : OpItem) -> Array[String] {
  let args = ["item", "get", item.id]
  if item.vault != "" {
    args.push("--vault")
    args.push(item.vault)
  }
  args.push("--reveal")
  args.push("--format")
  args.push("json")
  args
}

///|
fn op_str(o : Map[String, Json], k : String) -> String {
  match o.get(k) {
    Some(String(v)) => v
    _ => ""
  }
}

///|
/// The items of `op item list --format json`'s answer a request means, best first: those for its site (`uri`), then
/// those titled as it asks (`name`, or the site where no name is given): one titled exactly so first. At most 5.
pub fn op_items_for(listed : String, name : String, uri : String) -> Array[OpItem] {
  let v = @json.parse(listed) catch { _ => return [] }
  guard v is Array(items) else { return [] }
  let host = op_host_of(uri)
  let want = name.trim(chars=" ").to_owned().to_lower()
  let by_title = if want != "" { want } else { host }
  let ranked : Array[(Int, OpItem)] = []
  for it in items {
    guard it is Object(o) else { continue }
    let title = op_str(o, "title")
    let t = title.to_lower()
    let mut rank = 0
    if host != "" {
      match o.get("urls") {
        Some(Array(us)) =>
          for u in us {
            match u {
              Object(uo) => if @hostapi.login_for_host(op_str(uo, "href"), host) { rank = 3 }
              _ => ()
            }
          }
        _ => ()
      }
    }
    if by_title != "" && t == by_title {
      rank = rank + 2
    } else if by_title != "" && t.contains(by_title) {
      rank = rank + 1
    }
    guard rank > 0 else { continue }
    let vault = match o.get("vault") {
      Some(Object(vo)) => op_str(vo, "id")
      _ => ""
    }
    ranked.push(
      (rank, { id: op_str(o, "id"), title, username: op_str(o, "additional_information"), vault, category: op_str(o, "category") }),
    )
  }
  // (best first, else as 1Password listed them)
  let out : Array[OpItem] = []
  for r in [5, 4, 3, 2, 1] {
    for p in ranked {
      if p.0 == r && out.length() < 5 {
        out.push(p.1)
      }
    }
  }
  out
}

///|
/// What `op item get <id> --reveal --format json`'s answer holds for a request of `kind` (token | login | ssh_key |
/// ""): an account and password, a credential (an API credential's, else the first concealed field), or an SSH key's
/// private key (OpenSSH where 1Password gives that form).
pub fn op_secret_of(got : String) -> OpSecret {
  let none : OpSecret = { username: "", password: "", value: "", private_key: "" }
  let v = @json.parse(got) catch { _ => return none }
  let fields = match v {
    Object(o) =>
      match o.get("fields") {
        Some(Array(a)) => a
        _ => []
      }
    Array(a) => a
    _ => []
  }
  let mut username = ""
  let mut password = ""
  let mut credential = ""
  let mut concealed = ""
  let mut private_key = ""
  for f in fields {
    guard f is Object(o) else { continue }
    let id = op_str(o, "id").to_lower()
    let purpose = op_str(o, "purpose").to_lower()
    let label = op_str(o, "label").to_lower()
    let kind = op_str(o, "type").to_lower()
    let value = op_str(o, "value")
    if kind == "otp" || purpose == "otp" {
      continue
    }
    if id == "private_key" || label == "private key" {
      let openssh = match o.get("ssh_formats") {
        Some(Object(fo)) =>
          match fo.get("openssh") {
            Some(Object(so)) => op_str(so, "value")
            _ => ""
          }
        _ => ""
      }
      if private_key == "" {
        private_key = if openssh != "" { openssh } else { value }
      }
    } else if purpose == "username" || (purpose == "" && label == "username") {
      if username == "" {
        username = value
      }
    } else if purpose == "password" || (purpose == "" && label == "password") {
      if password == "" {
        password = value
      }
    } else if id == "credential" || label == "credential" || label == "token" || label == "api key" {
      if credential == "" {
        credential = value
      }
    } else if kind == "concealed" && value != "" && concealed == "" {
      concealed = value
    }
  }
  let value = if credential != "" {
    credential
  } else if password == "" {
    concealed
  } else {
    ""
  }
  { username, password, value, private_key }
}

///|
/// What `password.approve` is given of `s` for a request of `kind` (the core makes the secret of them as the request
/// asks: `buildSuppliedSecret`); None where it holds nothing such a request can use.
pub fn op_approve_params(s : OpSecret, kind : String) -> Array[(String, Json)]? {
  match kind {
    "ssh_key" => if s.private_key == "" { None } else { Some([("privateKey", Json::string(s.private_key))]) }
    "token" => {
      let tok = if s.value != "" { s.value } else { s.password }
      if tok == "" { None } else { Some([("value", Json::string(tok))]) }
    }
    _ =>
      if s.password != "" {
        let out : Array[(String, Json)] = [("password", Json::string(s.password))]
        if s.username != "" {
          out.push(("username", Json::string(s.username)))
        }
        Some(out)
      } else if s.value != "" {
        Some([("value", Json::string(s.value))])
      } else if s.private_key != "" && kind == "" {
        Some([("privateKey", Json::string(s.private_key))])
      } else {
        None
      }
  }
}
