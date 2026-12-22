import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("the monoid API keeps the repository that signs release notifications", () => {
  const program = String.raw`
import importlib.util, json

spec = importlib.util.spec_from_file_location("deploy", "cloud/deploy.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)
original = deploy.read_template()
monoid = deploy.for_cloud(original, "monoid")
print(json.dumps({"original": original["vars"], "monoid": monoid["vars"]}))
`;
  const result = spawnSync("python3", ["-c", program], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, STILLFAIL_CLOUD: "" },
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const { original, monoid } = JSON.parse(result.stdout);
  assert.equal(monoid.PUBLIC_ORIGIN, "https://app.monoid.build");
  assert.equal(monoid.BETA_ORIGIN, "https://app.monoid.zone");
  assert.equal(monoid.STATUS_REPO_ID, original.STATUS_REPO_ID);
});

test("stillfail drops org.still.fail while monoid keeps one org.monoid.build route and drops guest org", () => {
  const program = String.raw`
import copy, importlib.util, json

spec = importlib.util.spec_from_file_location("deploy", "cloud/deploy.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)
original = deploy.read_template()
monoid = deploy.for_cloud(copy.deepcopy(original), "monoid")
with_legacy = copy.deepcopy(original)
with_legacy["routes"].append({"pattern": "org.still.fail/v1/*", "zone_name": "still.fail"})
monoid_from_legacy = deploy.for_cloud(with_legacy, "monoid")
print(json.dumps({
    "original_routes": original["routes"],
    "original_vars": original["vars"],
    "monoid_routes": monoid["routes"],
    "monoid_vars": monoid["vars"],
    "monoid_from_legacy_routes": monoid_from_legacy["routes"],
    "monoid_guests": deploy.CLOUDS["monoid"]["guests"],
}))
`;
  const result = spawnSync("python3", ["-c", program], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, STILLFAIL_CLOUD: "" },
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(
    data.original_routes.some((r: { pattern: string }) => r.pattern === "org.still.fail/v1/*"),
    false,
  );
  assert.equal("ORG_ORIGIN" in data.original_vars, false);
  const expectedRoute = { pattern: "org.monoid.build/v1/*", zone_name: "monoid.build" };
  assert.deepEqual(
    data.monoid_routes.filter((r: { pattern: string }) => r.pattern === expectedRoute.pattern),
    [expectedRoute],
  );
  assert.deepEqual(
    data.monoid_from_legacy_routes.filter((r: { pattern: string }) => r.pattern === expectedRoute.pattern),
    [expectedRoute],
  );
  assert.equal(data.monoid_vars.ORG_ORIGIN, "https://org.monoid.build");
  assert.deepEqual(data.monoid_guests, [{ origin: "https://app.still.fail", beta: "https://app.youdid.wtf" }]);
});

test("retire-stillfail-org dry-run succeeds only on stillfail cloud and rejects monoid", () => {
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const ok = spawnSync("python3", ["cloud/deploy.py", "retire-stillfail-org", "--dry-run"], {
    cwd,
    env: { ...process.env, STILLFAIL_CLOUD: "", CLOUDFLARE_API_TOKEN: "" },
    encoding: "utf8",
  });
  assert.ifError(ok.error);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /org\.still\.fail/);
  assert.match(ok.stdout, /stillfail-org/);

  const bad = spawnSync("python3", ["cloud/deploy.py", "retire-stillfail-org", "--dry-run"], {
    cwd,
    env: { ...process.env, STILLFAIL_CLOUD: "monoid", CLOUDFLARE_API_TOKEN: "" },
    encoding: "utf8",
  });
  assert.ifError(bad.error);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /retire-stillfail-org is only for the still\.fail cloud/);
});

test("retire_stillfail_org unbinds domain, deletes worker and DNS idempotently, and fails closed", () => {
  const program = String.raw`
import contextlib, importlib.util, io, json, os
from unittest import mock

spec = importlib.util.spec_from_file_location("deploy", "cloud/deploy.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)

def run_case(responses, token="tok-secret"):
    calls = []
    it = iter(responses)
    def fake_req(tok, path, method="GET"):
        assert tok == token
        calls.append((method, path))
        return next(it)
    buf = io.StringIO()
    with mock.patch.dict(os.environ, {"CLOUDFLARE_API_TOKEN": token}, clear=False), \
         mock.patch.object(deploy, "account_id", return_value="acct123"), \
         mock.patch.object(deploy, "_cf_mgmt_request", side_effect=fake_req), \
         contextlib.redirect_stdout(buf):
        deploy.retire_stillfail_org(dry_run=False)
    return calls, buf.getvalue()

# 1. Full happy path: ignores unrelated domain/service and non-address DNS records.
calls, out = run_case([
    (200, {"success": True, "result": [
        {"id": "dom-1", "hostname": "org.still.fail", "service": "stillfail-org"},
        {"id": "dom-2", "hostname": "org.still.fail", "service": "other-svc"},
        {"id": "dom-3", "hostname": "app.still.fail", "service": "stillfail-org"},
    ]}),
    (200, {"success": True, "result": {}}),
    (200, {"success": True, "result": {}}),
    (200, {"success": True, "result": [{"id": "zone-1", "name": "still.fail"}]}),
    (200, {"success": True, "result": [
        {"id": "rec-a", "name": "org.still.fail", "type": "A"},
        {"id": "rec-aaaa", "name": "org.still.fail", "type": "AAAA"},
        {"id": "rec-cname", "name": "org.still.fail", "type": "CNAME"},
        {"id": "rec-txt", "name": "org.still.fail", "type": "TXT"},
        {"id": "rec-other", "name": "app.still.fail", "type": "A"},
    ]}),
    (204, {}),
    (404, {}),
    (200, {"success": True, "result": {}}),
])
assert calls == [
    ("GET", "/accounts/acct123/workers/domains?hostname=org.still.fail"),
    ("DELETE", "/accounts/acct123/workers/domains/dom-1"),
    ("DELETE", "/accounts/acct123/workers/scripts/stillfail-org"),
    ("GET", "/zones?name=still.fail"),
    ("GET", "/zones/zone-1/dns_records?name=org.still.fail"),
    ("DELETE", "/zones/zone-1/dns_records/rec-a"),
    ("DELETE", "/zones/zone-1/dns_records/rec-aaaa"),
    ("DELETE", "/zones/zone-1/dns_records/rec-cname"),
], calls
assert "unbound custom domain org.still.fail (dom-1)" in out
assert "deleted worker stillfail-org" in out
assert "deleted leftover DNS record org.still.fail (A)" in out
assert "deleted leftover DNS record org.still.fail (AAAA)" in out
assert "deleted leftover DNS record org.still.fail (CNAME)" in out

# 2. Idempotent repeat: no domain, worker 404, DNS 403 fallback.
calls, out = run_case([
    (200, {"success": True, "result": []}),
    (404, {"success": False, "errors": [{"code": 10007}]}),
    (403, {"success": False}),
])
assert "custom domain org.still.fail already unbound" in out
assert "worker stillfail-org already absent" in out
assert "HTTP 403" in out

# 3. Worker 400 with Cloudflare code 10007 treated as absent; dns_records 403 fallback.
calls, out = run_case([
    (200, {"success": True, "result": [{"id": "dom-x", "hostname": "org.still.fail", "service": "stillfail-org"}]}),
    (404, {}),
    (400, {"success": False, "errors": [{"code": 10007}]}),
    (200, {"success": True, "result": [{"id": "zone-1", "name": "still.fail"}]}),
    (403, {"success": False}),
])
assert "unbound custom domain org.still.fail (dom-x)" in out
assert "worker stillfail-org already absent" in out
assert "HTTP 403" in out

# 4. Non-200/404 errors fail closed.
for bad_seq in [
    [(500, {"success": False})],
    [(200, {"success": True, "result": [{"id": "dom-1", "hostname": "org.still.fail", "service": "stillfail-org"}]}), (403, {})],
    [(200, {"success": True, "result": []}), (500, {"success": False})],
    [(200, {"success": True, "result": []}), (204, {}), (500, {"success": False})],
    [(200, {"success": True, "result": []}), (204, {}), (200, {"success": True, "result": [{"id": "zone-1", "name": "still.fail"}]}), (200, {"success": True, "result": [{"id": "rec-1", "name": "org.still.fail", "type": "A"}]}), (400, {"success": False})],
]:
    try:
        run_case(bad_seq)
    except SystemExit as err:
        assert "tok-secret" not in str(err)
    else:
        raise AssertionError(f"expected SystemExit for {bad_seq}")

# 5. Missing token fails closed without calling Cloudflare.
with mock.patch.dict(os.environ, {"CLOUDFLARE_API_TOKEN": ""}, clear=False):
    try:
        deploy.retire_stillfail_org(dry_run=False)
    except SystemExit as err:
        assert "CLOUDFLARE_API_TOKEN is required" in str(err)
    else:
        raise AssertionError("expected SystemExit when token missing")

# 6. _cf_mgmt_request retries 5xx up to 3 times and never leaks token/body.
import urllib.error
def http_err(status, body=b"secret-body-tok"):
    return urllib.error.HTTPError("https://api.cloudflare.com", status, "tok-secret", {}, io.BytesIO(body))
def http_ok(data, status=200):
    r = io.BytesIO(json.dumps(data).encode())
    r.status = status
    return r
with mock.patch.object(deploy.urllib.request, "urlopen", side_effect=[http_err(502), http_err(503), http_ok({"success": True, "result": []})]) as m_open, \
     mock.patch.object(deploy.time, "sleep") as m_sleep:
    st, env = deploy._cf_mgmt_request("tok-secret", "/zones?name=still.fail")
    assert st == 200 and env["success"] is True
    assert m_open.call_count == 3
    assert m_sleep.call_count == 2
print("OK")
`;
  const result = spawnSync("python3", ["-c", program], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, STILLFAIL_CLOUD: "" },
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "OK");
});
