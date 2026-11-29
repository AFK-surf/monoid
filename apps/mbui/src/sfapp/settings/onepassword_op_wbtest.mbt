// Unit tests for 1Password `op` item matching and secret extraction.

///|
test "op_match_items ranks exact title first and matches URL host and allowed hosts" {
  let listed =
    #|[{"id":"i1","title":"GitHub Personal","category":"LOGIN","vault":{"id":"v1"},"urls":[{"href":"https://github.com/login"}]},
    #| {"id":"i2","title":"Stripe Prod Key","category":"API_CREDENTIAL","vault":{"id":"v2"},"urls":[{"href":"https://api.stripe.com"}]},
    #| {"id":"i3","title":"Stripe Prod Key Backup","category":"API_CREDENTIAL","vault":{"id":"v2"},"urls":[]}]
  let m1 = op_match_items(listed, "Stripe Prod Key", "https://api.stripe.com", ["api.stripe.com"])
  assert_eq(m1.length(), 2)
  assert_eq(m1[0].id, "i2")
  assert_eq(m1[0].vault, "v2")
  assert_eq(m1[1].id, "i3")

  let m2 = op_match_items(listed, "unrelated", "", ["api.github.com"])
  assert_eq(m2.length(), 1)
  assert_eq(m2[0].id, "i1")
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
