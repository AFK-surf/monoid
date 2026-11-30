// The program's reading of the ACP runtimes' lines held to what the TypeScript station made of them
// (as_typescript_said_test.mbt, written by station/test/runtime-cases.ts).

///|
/// runtime-cases.ts `long`.
fn long(n : Int) -> String {
  let out = StringBuilder()
  for i in 0..<n {
    if i % 7 == 3 {
      out.write_char((0xd83d : Int).unsafe_to_char())
      out.write_char((0xde00 : Int).unsafe_to_char())
    } else {
      out.write_char((0x61 + i % 26).unsafe_to_char())
    }
  }
  out.to_string()
}

///|
/// runtime-cases.ts `expand`: `<<long:N>>` as N characters.
fn expand(v : @jsjson.JValue) -> @jsjson.JValue {
  match v {
    Str(s) => {
      let t = s
      if t.has_prefix("<<long:") && t.has_suffix(">>") {
        let mut n = 0
        for i in 7..<(t.length() - 2) {
          n = n * 10 + (t.unsafe_charcode_at(i) - 0x30)
        }
        Str(long(n))
      } else {
        v
      }
    }
    Arr(items) => Arr(items.map(expand))
    Obj(fields) => Obj(fields.map(f => (f.0, expand(f.1))))
    v => v
  }
}

///|
/// runtime-cases.ts `folded`: a string past 512 code units as its length and their FNV-1a hash.
fn folded(v : @jsjson.JValue) -> @jsjson.JValue {
  match v {
    Str(s) if s.length() > 512 => {
      let mut h : UInt = 0x811c9dc5U
      for i in 0..<s.length() {
        h = (h ^ s.unsafe_get(i).to_int().reinterpret_as_uint()) * 0x01000193U
      }
      Str("<<\{s.length()}:\{h.to_string(radix=16)}>>")
    }
    Arr(items) => Arr(items.map(folded))
    Obj(fields) => Obj(fields.map(f => (f.0, folded(f.1))))
    v => v
  }
}

///|
fn parsed(s : String) -> @jsjson.JValue raise {
  @jsjson.parse(s) catch {
    _ => fail("not JSON: \{s}")
  }
}

///|
/// Whether what was said is what node said, compared as JSON.stringify writes each.
fn same(what : String, at : Int, got : @jsjson.JValue, said : String) -> Unit raise {
  let a = @jsjson.stringify(folded(got))
  let b = @jsjson.stringify(parsed(said))
  if a != b {
    fail("\{what} of step \{at}:\n got  \{a}\n said \{b}")
  }
}

///|
/// runtime-cases.ts `NOW`.
const NOW : Double = 1700000000000.0

///|
fn text_of(v : @jsjson.JValue?) -> String {
  match v {
    Some(Str(s)) => s
    _ => ""
  }
}

///|
test "each line as the TypeScript read it" {
  let mut s = @acp.Session::new("grok", kept=false)
  for at, step in steps_said {
    let (line, events, node, turn, state) = step
    let v = expand(parsed(line))
    let mut got : Array[@jsjson.JValue] = []
    let mut read = false
    if v.get("$new") is Some(n) {
      s = @acp.Session::new(text_of(n.get("flavor")), kept=n.get("kept") is Some(Bool(true)))
    } else if v.get("$prompt") is Some(p) {
      got = s.prompted(text_of(p.get("owner")), text_of(p.get("text")), now=() => NOW)
    } else if v.get("$resend") is Some(p) {
      got = s.resent(text_of(p.get("owner")))
    } else if v.get("$inject") is Some(p) {
      got = s.injected(text_of(p.get("id")), p.get("takeOver") is Some(Bool(true)), text_of(p.get("text")))
    } else if v.get("$session") is Some(Str(id)) {
      s.session = id
    } else if v.get("$opened") is Some(o) {
      s.opened(resumed=o.get("resumed") is Some(Bool(true)))
    } else if v.get("$aborting") is Some(_) {
      s.turn.aborting = true
    } else if v.get("$cut") is Some(_) {
      got = s.cut_short()
    } else {
      let said = s.line(v, () => NOW)
      got = said.events
      read = said.node
    }
    same("events", at, Arr(got), events)
    if read.to_string() != node {
      fail("whether Node reads step \{at}: \{read}, node said \{node}")
    }
    same("turn", at, s.turn.json(), turn)
    same("state", at, s.state(), state)
  }
}

///|
test "what a crash reads again as the TypeScript read it" {
  for at, r in replays_said {
    let (lines, result) = r
    guard expand(parsed(lines)) is Arr([Arr([Str(flavor), Bool(kept), Str(from_id)]), .. rest]) else { fail("not lines") }
    let replay = @acp.Replay::new(flavor, kept~, from_id)
    for v in rest {
      replay.line(v)
    }
    let usages = replay.finish(() => NOW)
    let session = replay.session()
    let got = @jsjson.JValue::Obj([
      ("session", Str(session.session)),
      ("turn", session.turn.json()),
      ("live", session.state()),
      ("opened", replay.opened().unwrap_or(Null)),
      ("usages", Arr(usages)),
    ])
    same("replay", at, got, result)
  }
}

///|
/// Kiro CLI's name of a station tool (`Running: @stillfail/<tool>`) is the station's; any other title stays.
test "kiro_update names the station's tools as the station does" {
  let titled = fn(title : String) -> @jsjson.JValue {
    @jsjson.JValue::Obj([("sessionUpdate", Str("tool_call")), ("title", Str(title))])
  }
  let title_of = fn(v : @jsjson.JValue?) -> String {
    match v {
      Some(Obj(entries)) => {
        for e in entries {
          if e.0 == "title" && e.1 is Str(t) {
            return t
          }
        }
        ""
      }
      _ => ""
    }
  }
  assert_eq(title_of(@acp.kiro_update(Some(titled("Running: @stillfail/chat_post")))), "mcp__stillfail__chat_post")
  assert_eq(title_of(@acp.kiro_update(Some(titled("Running: ls -la")))), "Running: ls -la")
  assert_eq(title_of(@acp.kiro_update(Some(titled("Running: @other/tool")))), "Running: @other/tool")
}

///|
/// Kiro CLI's config options changed are Node's to read; its steps and other notices are not.
test "kiro_tunes: a Kiro session's config options changed are Node's to read" {
  let options = "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"s\",\"update\":{\"sessionUpdate\":\"config_option_update\",\"configOptions\":[]}}}"
  let chunk = "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"s\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\"}}}"
  let metadata = "{\"jsonrpc\":\"2.0\",\"method\":\"_kiro.dev/metadata\",\"params\":{\"sessionId\":\"s\"}}"
  assert_true(@acp.kiro_tunes(Some(@jsjson.parse(options))))
  assert_false(@acp.kiro_tunes(Some(@jsjson.parse(chunk))))
  assert_false(@acp.kiro_tunes(Some(@jsjson.parse(metadata))))
  let kiro = @acp.Session::new("kiro", kept=true)
  assert_true(kiro.line(@jsjson.parse(options), () => 0.0).node)
  assert_false(kiro.line(@jsjson.parse(chunk), () => 0.0).node)
  assert_false(kiro.line(@jsjson.parse(metadata), () => 0.0).node)
  let other = @acp.Session::new("agy", kept=true)
  assert_false(other.line(@jsjson.parse(options), () => 0.0).node)
}
