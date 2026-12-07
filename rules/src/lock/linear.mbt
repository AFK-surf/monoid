// A workspace chain that did not move, read with its members' own logs (`person` entries bind a member to one): each
// bound member's app devices are what their log says now, never what the chain keeps of them. So an app device the
// person took off their log, or a web page they took off there or that ran out, is out of every workspace that binds
// them at once, with nothing written on any workspace's chain; and a web page they put on their log counts in each of
// those workspaces as it does after a move (`state4.mbt`: its `at` no further ahead of the keeper's clock than
// `web_skew_secs`, not run out by it). A web page the chain itself names stays by its entry, as before (a device still
// approves one on the chain where it moved nowhere). A member bound to a log not given is let in by none of their app
// devices (fail closed, that member alone) and their log is named in `needs`, so the keeper asks for it. A member bound
// to none keeps what the chain says of them. Members, roles, passkeys, stations and settings stay the chain's.

///|
pub(all) struct Linear {
  lock : LockState
  /// The genesis hashes of the logs a bound member is bound by that were not among those given (or did not fold).
  needs : Array[String]
  /// Since when and until when (unix seconds, `[from, until)`) this reading stands by the clock alone: the nearest web
  /// device's `at - web_skew_secs` or `exp` of a bound log passed, and the nearest to come (infinite where none).
  from : Double
  until : Double
}

///|
/// `s` (a folded chain, its own) with each bound member's devices as their log (`chains`, each log's active chain)
/// says at `now` (unix seconds, this keeper's clock). A chain turned off or moved, or one binding nobody, is `s` itself.
/// The maps it does not change are `s`'s own, as a state the rules make is read and never written on.
pub fn resolve_linear_persons(s : LockState, chains : Array[Array[Json]], now : Double, c : &Crypto) -> Linear {
  let inf = 1.0 / 0.0
  if s.disabled || s.moved is Some(_) || s.persons.length() == 0 {
    return { lock: s, needs: [], from: -inf, until: inf }
  }
  let bound = fn(sub : String) { s.persons.contains(sub) && s.members.contains(sub) }
  // (a device of the chain's that goes by the bound log instead: an app, never a web page)
  let by_log = fn(d : Device) { d.kind == "app" && bound(d.sub) }
  let out : LockState = {
    ..s,
    devices: Map([]),
    sign_keys: Map([]),
    extra_devices: [],
    signed: Map([]),
  }
  for id, d in s.devices {
    if !by_log(d) {
      out.devices[id] = d
      if s.sign_keys.get(id) is Some(ks) {
        out.sign_keys[id] = ks
      }
    }
  }
  for entry in s.extra_devices {
    if !by_log(entry.0) {
      out.extra_devices.push(entry)
    }
  }
  for sub, _ in s.signed {
    if !bound(sub) {
      out.signed[sub] = ()
    }
  }
  let needs : Array[String] = []
  let mut from = -inf
  let mut until = inf
  for sub, root in s.persons {
    if !s.members.contains(sub) {
      continue
    }
    guard linear_log(chains, sub, root, c) is Some(p) else {
      if !needs.contains(root) {
        needs.push(root)
      }
      continue
    }
    for _, d in p.devices {
      put_member_device(
        out,
        { id: d.id, sub, kind: "app", label: d.label, sign_key: d.sign_key, endpoints: None, exp: None, by: None, own: true },
        d.sign_keys,
      )
      if d.sign_key is Some(_) {
        out.signed[sub] = ()
      }
    }
    for _, w in p.webs {
      for x in [w.at - web_skew_secs, w.exp] {
        if x <= now {
          from = if x > from { x } else { from }
        } else {
          until = if x < until { x } else { until }
        }
      }
      if w.at <= now + web_skew_secs && now < w.exp {
        put_member_device(
          out,
          { id: w.id, sub, kind: "web", label: w.label, sign_key: None, endpoints: None, exp: Some(w.exp), by: None, own: true },
          [],
        )
      }
    }
  }
  { lock: out, needs, from, until }
}

///|
/// Member `sub`'s log of genesis hash `root` among `chains`, folded: the first given whose genesis is that and that
/// folds as `sub`'s; none where none does.
fn linear_log(chains : Array[Array[Json]], sub : String, root : String, c : &Crypto) -> Person? {
  for chain in chains {
    if chain.length() == 0 || text_of(field(Some(chain[0]), "ws")) != Some(person_ws(sub)) {
      continue
    }
    let genesis = entry_hash(chain[0], c) catch { _ => continue }
    if genesis != root {
      continue
    }
    if (try Ok(fold_person(chain, sub, c)) catch { e => Err(e) }) is Ok(p) {
      return Some(p)
    }
  }
  None
}
