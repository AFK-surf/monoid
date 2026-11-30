///|
test "password op: a request's host is read from its uri" {
  assert_eq(op_host_of("https://API.github.com/repos?x=1"), "api.github.com")
  assert_eq(op_host_of("192.168.1.1"), "192.168.1.1")
  assert_eq(op_host_of("http://admin@tplogin.cn:8080/"), "tplogin.cn")
  assert_eq(op_host_of(""), "")
}

///|
test "password op: items are matched by site, then title, best first" {
  let listed =
    #|[
    #|  {"id":"a","title":"Router notes","category":"SECURE_NOTE","vault":{"id":"v1"}},
    #|  {"id":"b","title":"TP-Link","category":"LOGIN","vault":{"id":"v1"},"additional_information":"admin",
    #|   "urls":[{"href":"http://192.168.1.1"}]},
    #|  {"id":"c","title":"tp-link","category":"PASSWORD","vault":{"id":"v2"}},
    #|  {"id":"d","title":"GitHub","category":"API_CREDENTIAL","vault":{"id":"v1"}}
    #|]
  let found = op_items_for(listed, "TP-Link", "192.168.1.1")
  assert_eq(found.map(fn(i) { i.id }), ["b", "c"])
  assert_eq(found[0], { id: "b", title: "TP-Link", username: "admin", vault: "v1", category: "LOGIN" })
  // (no name: the site's items, and those titled as the site)
  assert_eq(op_items_for(listed, "", "https://192.168.1.1/").map(fn(i) { i.id }), ["b"])
  assert_eq(op_items_for(listed, "nothing", "").length(), 0)
  assert_eq(op_items_for("not json", "x", "").length(), 0)
  assert_eq(op_get_args(found[1]), ["item", "get", "c", "--vault", "v2", "--reveal", "--format", "json"])
}

///|
test "password op: a login's, a credential's and an SSH key's secrets are taken for the kind asked" {
  let login =
    #|{"id":"b","fields":[
    #|  {"id":"username","type":"STRING","purpose":"USERNAME","label":"username","value":"admin"},
    #|  {"id":"password","type":"CONCEALED","purpose":"PASSWORD","label":"password","value":"s3cret"},
    #|  {"id":"totp","type":"OTP","label":"one-time password","value":"otpauth://x","totp":"123456"}
    #|]}
  let s = op_secret_of(login)
  assert_eq(s, { username: "admin", password: "s3cret", value: "", private_key: "" })
  assert_eq(op_approve_params(s, ""), Some([("password", Json::string("s3cret")), ("username", Json::string("admin"))]))
  assert_eq(op_approve_params(s, "token"), Some([("value", Json::string("s3cret"))]))
  assert_eq(op_approve_params(s, "ssh_key"), None)
  let api =
    #|{"fields":[{"id":"credential","type":"CONCEALED","label":"credential","value":"ghp_x"},
    #|  {"id":"hostname","type":"STRING","label":"hostname","value":"api.github.com"}]}
  assert_eq(op_approve_params(op_secret_of(api), "token"), Some([("value", Json::string("ghp_x"))]))
  assert_eq(op_approve_params(op_secret_of(api), ""), Some([("value", Json::string("ghp_x"))]))
  let ssh =
    #|{"fields":[{"id":"private_key","type":"SSHKEY","label":"private key","value":"-----BEGIN PRIVATE KEY-----",
    #|  "ssh_formats":{"openssh":{"value":"-----BEGIN OPENSSH PRIVATE KEY-----"}}}]}
  assert_eq(op_approve_params(op_secret_of(ssh), "ssh_key"), Some([("privateKey", Json::string("-----BEGIN OPENSSH PRIVATE KEY-----"))]))
  assert_eq(op_approve_params(op_secret_of("{}"), "login"), None)
}
