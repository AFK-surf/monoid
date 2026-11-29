// Unit tests for 1Password `op` item matching, ranking, and secret extraction.

///|
test "op_match_items ranks exact title > host match > title-contains-query and rejects short-title false positives" {
  let listed =
    #|[{"id":"short","title":"Git","category":"LOGIN","vault":{"id":"v0","name":"Personal"},"urls":[]},
    #| {"id":"loose","title":"GitHub Deploy Token Staging","category":"API_CREDENTIAL","vault":{"id":"v1","name":"Work"},"urls":[]},
    #| {"id":"host","title":"CI Bot Cred","category":"LOGIN","vault":{"id":"v2","name":"Ops"},"urls":[{"href":"https://api.github.com"}]},
    #| {"id":"exact","title":"GitHub Deploy Token","category":"API_CREDENTIAL","vault":{"id":"v3","name":"Deploy"},"urls":[]}]
  let m = op_match_items(listed, "GitHub Deploy Token", "https://api.github.com", ["api.github.com"])
  // "Git" (short title contained in query) MUST NOT match!
  assert_eq(m.length(), 3)
  assert_eq(m[0].id, "exact")
  assert_eq(m[0].vault, "Deploy")
  assert_eq(m[1].id, "host")
  assert_eq(m[2].id, "loose")
}

///|
test "op_extract_secret extracts token, login, and ssh_key fields from op item get JSON" {
  let tok_json =
    #|{"id":"i2","fields":[{"id":"credential","label":"credential","type":"CONCEALED","value":"sk_live_1p_777"}]}
  assert_eq(op_extract_secret(tok_json, "token"), ("sk_live_1p_777", "", "", ""))

  let login_json =
    #|{"id":"i1","fields":[{"id":"username","purpose":"USERNAME","value":"alice"},{"id":"password","purpose":"PASSWORD","value":"pw_secret"}]}
  assert_eq(op_extract_secret(login_json, "login"), ("", "alice", "pw_secret", ""))

  let ssh_json =
    #|{"id":"i4","fields":[{"id":"private_key","label":"private key","type":"SSHKEY","value":"-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----"}]}
  let (_, _, _, pk) = op_extract_secret(ssh_json, "ssh_key")
  assert_true(pk.contains("BEGIN OPENSSH PRIVATE KEY"))
}
