// White-box unit & adversarial security tests for O(1) wire-identity tail scanning in `Client::later_at`.

///|
fn wire_test_client() -> Client {
  let c = Client::new(fn(_) { () })
  c.keep(fn(name, _) {
    match name {
      "chats" | "chatJobs" | "station" | "prefs" => 16
      _ => 0
    }
  })
  c.show_kept(fn(name) { name == "chatJobs" || name == "station" || name == "prefs" })
  c.device_global(fn(name) { name == "prefs" })
  c
}

///|
test "tail_wire_gen parses canonical wire suffixes and rejects spoofed or non-canonical forms" {
  // Standard canonical payloads from core-ts `to()`
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":{},\"conn\":1,\"authGen\":2}"), Some((Some(1L), Some(2), None)))
  assert_eq(tail_wire_gen("{\"id\":1,\"delta\":[],\"conn\":123456789012345,\"authGen\":7,\"vaultGen\":9}"), Some((Some(123456789012345L), Some(7), Some(9))))
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":\"ok\",\"conn\":3,\"authGen\":0}"), Some((Some(3L), Some(0), None)))
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":true,\"conn\":4,\"authGen\":5}"), Some((Some(4L), Some(5), None)))
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":false,\"conn\":4,\"authGen\":5}"), Some((Some(4L), Some(5), None)))
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":null,\"conn\":4,\"authGen\":5}"), Some((Some(4L), Some(5), None)))
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":42,\"conn\":4,\"authGen\":5}"), Some((Some(4L), Some(5), None)))
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":{},\"conn\":9}"), Some((Some(9L), None, None)))
  // Any permutation of conn / authGen / vaultGen at the root tail
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":{},\"vaultGen\":3,\"authGen\":2,\"conn\":1}"), Some((Some(1L), Some(2), Some(3))))

  // Adversarial nested spoof attempts MUST return None (force full @json.parse fallback)
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":{\"x\":1,\"conn\":1,\"authGen\":2}}"), None)
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":\"x,\\\"conn\\\":1,\\\"authGen\\\":2\"}"), None)
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":[{\"conn\":1,\"authGen\":2}]}"), None)

  // Non-canonical / malformed / duplicate / oversized numbers MUST return None
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":{},\"conn\":1,\"authGen\":2,\"extra\":3}"), None)
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":{},\"conn\":1,\"authGen\":2,\"extra\":true}"), None)
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":{},\"conn\":1,\"conn\":2,\"authGen\":2}"), None)
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":{},\"conn\":01,\"authGen\":2}"), None)
  // Negative / float on preceding field stops peeling before `conn`, leaving `conn=None` so caller falls back to `@json.parse`
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":{},\"conn\":-1,\"authGen\":2}"), Some((None, Some(2), None)))
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":{},\"conn\":1.0,\"authGen\":2}"), Some((None, Some(2), None)))
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":{},\"conn\":1,\"authGen\":-2}"), None)
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":{},\"conn\":1,\"authGen\":2.0}"), None)
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":{},\"conn\":1234567890123456,\"authGen\":2}"), None)
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":{},\"conn\":1,\"authGen\":1000000000}"), None)
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":{}, \"conn\":1,\"authGen\":2}"), Some((None, Some(2), None)))
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":{},\"conn\":1, \"authGen\":2}"), None)
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":{},\"conn\":1,\"authGen\":2} "), None)
  assert_eq(tail_wire_gen("{\"id\":1,\"value\":,\"conn\":1,\"authGen\":2}"), None)
}

///|
test "Client::later_at skips JSON parse on handshaked ending subs and still enforces conn/authGen/vaultGen" {
  let c = wire_test_client()
  assert_true(c.receive("{\"auth\":{\"conn\":5,\"global\":2,\"aggregate\":2,\"vaultGlobal\":3,\"scopes\":{\"wsA\":4},\"vaults\":{}}}"))

  // 1. Kept ending sub: fresh canonical tail takes O(1) zero-parse fast path (unparseable body proves no @json.parse!)
  let s = c.subscribe("station", params={ "scope": "wsA", "station": "wsA/st1" })
  assert_true(c.receive("{\"id\":1,\"value\":{\"n\":1},\"conn\":5,\"authGen\":4}"))
  c.unsubscribe(s)
  let v_before = s.version
  // Stale authGen=3 with unparseable body -> rejected in O(1) without touching s.version or s.later
  assert_true(c.later("{\"id\":1,\"value\":{never read},\"conn\":5,\"authGen\":3}"))
  assert_eq(s.version, v_before)
  assert_true(s.later is None)
  // Stale conn=4 with unparseable body -> rejected in O(1)
  assert_true(c.later("{\"id\":1,\"value\":{never read},\"conn\":4,\"authGen\":4}"))
  assert_eq(s.version, v_before)
  assert_true(s.later is None)
  // Fresh conn=5, authGen=4 with unparseable body -> accepted in O(1) without parsing body
  assert_true(c.later("{\"id\":1,\"value\":{never read},\"conn\":5,\"authGen\":4}"))
  assert_eq(s.version, v_before + 1)
  // Replaced by real valid whole value + delta, both fresh on fast path
  assert_true(c.later("{\"id\":1,\"value\":{\"n\":10},\"conn\":5,\"authGen\":4}"))
  assert_true(c.later("{\"id\":1,\"delta\":[{\"path\":[\"n\"],\"set\":11}],\"conn\":5,\"authGen\":4}"))
  // Spoofed nested object with no root conn/authGen -> falls back to @json.parse and is REJECTED (never clobbers n=11!)
  assert_true(c.later("{\"id\":1,\"value\":{\"n\":999,\"conn\":5,\"authGen\":4}}"))
  // Spoofed string tail -> falls back to @json.parse and is REJECTED
  assert_true(c.later("{\"id\":1,\"value\":\"evil,\\\"conn\\\":5,\\\"authGen\\\":4\"}"))
  // Unparseable garbage without valid tail -> falls back to @json.parse and is fail-closed REJECTED (never clobbers n=11!)
  assert_true(c.later("{\"id\":1,\"value\":{corrupt_no_tail"))
  // Non-canonical key order (authGen before value, conn at tail) -> falls back to @json.parse and accepts fresh delta!
  assert_true(c.later("{\"id\":1,\"delta\":[{\"path\":[\"n\"],\"set\":12}],\"extra\":true,\"conn\":5,\"authGen\":4}"))
  assert_true(c.receive("{\"id\":1,\"v\":\"k:st1\",\"conn\":5,\"authGen\":4}"))
  let s2 = c.subscribe("station", params={ "scope": "wsA", "station": "wsA/st1" })
  assert_eq(s2.value.unwrap().stringify(), "{\"n\":12}")

  // 2. Discarded ending sub (!s.keeping && !has_from): drops immediately before any tail/JSON inspection
  let r1 = c.subscribe("chatRows", params={ "station": "wsA/st1", "limit": 2 })
  assert_true(c.receive("{\"id\":3,\"value\":{\"items\":[]},\"conn\":5,\"authGen\":4}"))
  let r2 = c.subscribe("chatRows", params={ "station": "wsA/st1", "limit": 4 })
  c.unsubscribe(r1)
  c.unsubscribe(r2)
  assert_true(c.later("{\"id\":3,\"value\":{never read"))
  assert_true(r1.later is None)

  // 3. Ending kept sub with no value yet (!s.holds()): delta is discarded immediately before any parse
  let k0 = c.subscribe("chatJobs", params={ "scope": "wsA" })
  c.unsubscribe(k0)
  let kv0 = k0.version
  assert_true(c.later("{\"id\":5,\"delta\":[never read"))
  assert_eq(k0.version, kv0)
  assert_true(k0.later is None)

  // 4. Device-global topic requires only `conn` (no `authGen` needed) on fast path
  let p = c.subscribe("prefs")
  assert_true(c.receive("{\"id\":6,\"value\":{\"dark\":false},\"conn\":5}"))
  c.unsubscribe(p)
  let pv0 = p.version
  assert_true(c.later("{\"id\":6,\"value\":{never read},\"conn\":4}"))
  assert_eq(p.version, pv0)
  assert_true(c.later("{\"id\":6,\"value\":{never read},\"conn\":5}"))
  assert_eq(p.version, pv0 + 1)
  assert_true(c.later("{\"id\":6,\"value\":{\"dark\":true},\"conn\":5}"))
  assert_true(c.receive("{\"id\":6,\"v\":\"k:p\",\"conn\":5}"))
  let p2 = c.subscribe("prefs")
  assert_eq(p2.value.unwrap().stringify(), "{\"dark\":true}")
}

///|
test "text_stale_for matches msg_stale_for across valid, reordered, duplicate, and vault payloads" {
  let c = wire_test_client()
  assert_true(
    c.receive(
      "{\"auth\":{\"conn\":7,\"global\":2,\"aggregate\":3,\"vaultGlobal\":4,\"scopes\":{\"wsA\":3},\"vaults\":{\"wsA/v1\":5}}}",
    ),
  )
  let ws_sub = c.subscribe("station", params={ "scope": "wsA", "station": "wsA/st1" })
  let vault_sub = c.subscribe("vaultItems", params={ "workspace": "wsA", "vault": "v1" })
  let dev_sub = c.subscribe("prefs")
  let cases = [
    "{\"id\":1,\"value\":{},\"conn\":7,\"authGen\":3}",
    "{\"id\":1,\"value\":{},\"conn\":7,\"authGen\":2}",
    "{\"id\":1,\"value\":{},\"conn\":6,\"authGen\":3}",
    "{\"id\":1,\"value\":{},\"conn\":7,\"authGen\":3,\"vaultGen\":5}",
    "{\"id\":1,\"value\":{},\"conn\":7,\"authGen\":3,\"vaultGen\":4}",
    "{\"id\":1,\"value\":{},\"conn\":7}",
    "{\"id\":1,\"value\":{\"conn\":7,\"authGen\":3,\"vaultGen\":5}}",
    "{\"id\":1,\"value\":\"x,\\\"conn\\\":7,\\\"authGen\\\":3,\\\"vaultGen\\\":5\"}",
    "{\"id\":1,\"authGen\":3,\"value\":{},\"conn\":7}",
    "{\"id\":1,\"vaultGen\":5,\"value\":{},\"conn\":7,\"authGen\":3}",
    "{\"id\":1,\"conn\":1,\"authGen\":1,\"value\":{},\"conn\":7,\"authGen\":3,\"vaultGen\":5}",
    "{\"id\":1,\"value\":{},\"conn\":7,\"conn\":6,\"authGen\":3,\"vaultGen\":5}",
    "{\"id\":1,\"value\":{},\"conn\":7,\"authGen\":3,\"vaultGen\":5,\"extra\":1}",
    "{\"id\":1,\"value\":{},\"conn\":7.0,\"authGen\":3,\"vaultGen\":5}",
    "{\"id\":1,\"value\":{},\"conn\":-1,\"authGen\":3,\"vaultGen\":5}",
    "{\"id\":1,\"value\":{}, \"conn\": 7, \"authGen\": 3, \"vaultGen\": 5 }",
  ]
  for sub in [ws_sub, vault_sub, dev_sub] {
    for text in cases {
      let parsed = @json.parse(text) catch { _ => fail("case must be valid JSON: " + text) }
      guard parsed is Object(m) else { fail("expected object") }
      let expected = c.msg_stale_for(m, sub)
      let got = c.text_stale_for(text, sub)
      assert_eq(got, expected, msg="mismatch for sub=" + topic_name(sub.topic) + " text=" + text)
    }
  }
}
