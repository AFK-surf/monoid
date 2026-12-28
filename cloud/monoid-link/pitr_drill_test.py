import copy
import hashlib
import http.server
import importlib.util
import io
import json
import subprocess
import tempfile
import threading
import unittest
import uuid
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent.parent
SPEC = importlib.util.spec_from_file_location("monoid_link_pitr_drill", HERE / "pitr_drill.py")
assert SPEC and SPEC.loader
drill = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(drill)

VALID_WORKER_JS = (
    'import { DurableObject } from "cloudflare:workers";\n'
    "export class UserDO extends DurableObject {}\n"
    "export class ChannelDO extends DurableObject {}\n"
    "export class DirectoryDO extends DurableObject {}\n"
    "export class WsConnDO extends DurableObject {}\n"
    "export class RelayRoomDO extends DurableObject {}\n"
    "export class AccountDO extends DurableObject {}\n"
    "export default { async fetch() { return Response.json({ ok: true }); } };\n"
)


def make_bundle(root: Path) -> Path:
    bundle = root / "dist-bundle"
    (bundle / "dist").mkdir(parents=True)
    worker_bytes = VALID_WORKER_JS.encode("utf-8")
    (bundle / "dist" / "index.js").write_bytes(worker_bytes)
    manifest = {
        "files": [
            {
                "path": "dist/index.js",
                "sha256": hashlib.sha256(worker_bytes).hexdigest(),
                "bytes": len(worker_bytes),
            }
        ]
    }
    (bundle / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return bundle


def read_cbor(data):
    """A map of counts, bytes, texts and maps, as RFC 8949 says."""

    def read(at):
        major, n = data[at] >> 5, data[at] & 31
        at += 1
        if n >= 24:
            size = 1 << n - 24
            n, at = int.from_bytes(data[at:at + size], "big"), at + size
        if major == 0:
            return n, at
        if major in (2, 3):
            part = data[at:at + n]
            return (part if major == 2 else part.decode("utf-8")), at + n
        assert major == 5, major
        found = {}
        for _ in range(n):
            key, at = read(at)
            found[key], at = read(at)
        return found, at

    value, end = read(0)
    assert end == len(data)
    return value


def signature_holds(public_b64u, message, sig):
    script = (
        "const c=require('node:crypto');const r=JSON.parse(require('node:fs').readFileSync(0,'utf8'));"
        "const k=c.createPublicKey({key:{kty:'OKP',crv:'Ed25519',x:r.pk},format:'jwk'});"
        "process.exit(c.verify(null,Buffer.from(r.m,'hex'),k,Buffer.from(r.s,'hex'))?0:1)"
    )
    said = json.dumps({"pk": public_b64u, "m": message.hex(), "s": sig.hex()})
    return subprocess.run(["node", "-e", script], input=said, text=True).returncode == 0


class MonoidLinkPitrDrillTests(unittest.TestCase):
    def test_template_hardcoded_isolated_custom_domain(self):
        cfg = drill.deploy.parse_jsonc_strict(drill.DEFAULT_TEMPLATE)
        drill.assert_exact_drill_template_config(cfg)
        drill.assert_no_collision(cfg, drill.deploy.CLOUD_DIR)
        self.assertEqual(cfg["name"], "monoid-link-pitr-drill")
        self.assertEqual(cfg["main"], "drill_entry.js")
        self.assertFalse(cfg["workers_dev"])
        self.assertFalse(cfg["preview_urls"])
        self.assertEqual(cfg["routes"], [{"pattern": "link-drill.monoid.build", "custom_domain": True}])
        self.assertNotIn("route", cfg)
        self.assertNotIn("ratelimits", cfg)
        self.assertEqual(cfg["vars"]["MONOID_LINK_ENV"], "development")
        self.assertEqual(cfg["vars"]["MONOID_LINK_ALLOW_PASSWORD_AUTH"], "true")
        self.assertEqual(cfg["vars"]["ALLOW_TEST_HOOKS"], "false")
        self.assertNotIn("PITR_ADMIN_TOKEN", cfg["vars"])
        self.assertNotIn("DRILL_GATE_TOKEN", cfg["vars"])

    def test_valid_bundle_and_real_wrangler_dry_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bundle = make_bundle(root)
            stdout = io.StringIO()
            with redirect_stdout(stdout):
                rc = drill.main(["--bundle-dir", str(bundle), "--dry-run"])
            self.assertEqual(rc, 0)
            output = stdout.getvalue()
            self.assertIn('"name": "monoid-link-pitr-drill"', output)
            self.assertIn('"workers_dev": false', output)
            self.assertIn('"preview_urls": false', output)
            self.assertIn('"pattern": "link-drill.monoid.build"', output)
            self.assertIn("drill_entry.js", output)
            self.assertNotIn('"ratelimits"', output)
            self.assertNotIn('"account_id"', output)
            self.assertIn("env.USERS (UserDO)", output)
            self.assertNotIn("env.CONNECT_RATE_LIMITER", output)
            self.assertNotIn("env.PAIR_RATE_LIMITER", output)
            self.assertIn("--dry-run: exiting now.", output)

            # Confirm wrangler --dry-run actually emits BOTH drill_entry.js and dist/index.js with no_bundle=true.
            t_dir = root / "verify-outdir"
            t_dir.mkdir()
            (t_dir / "dist").mkdir()
            (t_dir / "dist" / "index.js").write_bytes((bundle / "dist" / "index.js").read_bytes())
            entry_path = drill.write_drill_entry(t_dir)
            empty_assets = t_dir / "empty-assets"
            empty_assets.mkdir()
            cfg = drill.build_rendered_drill_config(
                drill.DEFAULT_TEMPLATE,
                staged_main=entry_path,
                staged_assets=empty_assets,
                account_id=None,
            )
            cfg_path = t_dir / "wrangler.json"
            cfg_path.write_text(json.dumps(cfg), encoding="utf-8")
            out_dir = t_dir / "out"
            subprocess.run(
                [str(drill.deploy.WRANGLER_BIN), "deploy", "--config", str(cfg_path), "--dry-run", "--outdir", str(out_dir)],
                cwd=t_dir,
                capture_output=True,
                text=True,
                check=True,
            )
            emitted = sorted(str(p.relative_to(out_dir)) for p in out_dir.rglob("*") if p.is_file())
            self.assertIn("drill_entry.js", emitted)
            self.assertIn("dist/index.js", emitted)

    def test_rejects_tampered_config_and_collisions(self):
        base = drill.deploy.parse_jsonc_strict(drill.DEFAULT_TEMPLATE)

        mutations = []
        c = copy.deepcopy(base)
        c["name"] = "monoid-link-server"
        mutations.append(("prod link name", c))

        c = copy.deepcopy(base)
        c["name"] = "stillfail-cloud"
        mutations.append(("cloud name", c))

        c = copy.deepcopy(base)
        c["name"] = "monoid-link-other-worker"
        mutations.append(("arbitrary name", c))

        c = copy.deepcopy(base)
        c["routes"] = [{"pattern": "link.monoid.build", "custom_domain": True}]
        mutations.append(("prod route", c))

        c = copy.deepcopy(base)
        c["routes"] = [{"pattern": "other.monoid.build", "custom_domain": True}]
        mutations.append(("other route", c))

        c = copy.deepcopy(base)
        c["route"] = "link-drill.monoid.build/*"
        mutations.append(("singular route", c))

        c = copy.deepcopy(base)
        c["ratelimits"] = [{"name": "CONNECT_RATE_LIMITER", "namespace_id": "1001", "simple": {"limit": 120, "period": 60}}]
        mutations.append(("ratelimits added", c))

        c = copy.deepcopy(base)
        c["workers_dev"] = True
        mutations.append(("workers_dev enabled", c))

        c = copy.deepcopy(base)
        c["preview_urls"] = True
        mutations.append(("preview_urls enabled", c))

        c = copy.deepcopy(base)
        c["vars"]["MONOID_LINK_ENV"] = "production"
        mutations.append(("prod env var", c))

        c = copy.deepcopy(base)
        c["vars"]["PITR_ADMIN_TOKEN"] = "hardcoded"
        mutations.append(("pitr secret in vars", c))

        c = copy.deepcopy(base)
        c["vars"]["DRILL_GATE_TOKEN"] = "hardcoded"
        mutations.append(("gate secret in vars", c))

        c = copy.deepcopy(base)
        c["build"] = {"command": "echo nope"}
        mutations.append(("build key", c))

        for label, mutated in mutations:
            with self.subTest(label=label):
                with self.assertRaises(SystemExit):
                    drill.assert_exact_drill_template_config(mutated)

        for bad_name in ("monoid-link-server", "stillfail-cloud", "stillfail-relay", "other-name"):
            with self.subTest(collision=bad_name):
                bad = copy.deepcopy(base)
                bad["name"] = bad_name
                with self.assertRaises(SystemExit):
                    drill.assert_no_collision(bad, drill.deploy.CLOUD_DIR)

    def test_drill_entry_wrapper_enforces_gate_and_exports_dos(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "dist").mkdir()
            (root / "dist" / "index.js").write_text(
                "export class UserDO {}\n"
                "export class ChannelDO {}\n"
                "export class DirectoryDO {}\n"
                "export class WsConnDO {}\n"
                "export class RelayRoomDO {}\n"
                "export class AccountDO {}\n"
                "export default {\n"
                "  async fetch(req) {\n"
                "    const u = new URL(req.url);\n"
                "    return Response.json({ ok: true, method: req.method, path: u.pathname }, { status: u.pathname === '/api/v1/auth/register' ? 201 : 200 });\n"
                "  }\n"
                "};\n",
                encoding="utf-8",
            )
            drill.write_drill_entry(root)
            js_check = (
                "import assert from 'node:assert/strict';\n"
                "import * as mod from './drill_entry.js';\n"
                "for (const cls of ['UserDO','ChannelDO','DirectoryDO','WsConnDO','RelayRoomDO','AccountDO']) {\n"
                "  assert.equal(typeof mod[cls], 'function', cls);\n"
                "}\n"
                "const env = { DRILL_GATE_TOKEN: 'g'.repeat(64) };\n"
                "const r1 = await mod.default.fetch(new Request('https://link-drill.monoid.build/healthz'), env, {});\n"
                "assert.equal(r1.status, 200);\n"
                "const r2 = await mod.default.fetch(new Request('https://link-drill.monoid.build/healthz', { method: 'POST' }), env, {});\n"
                "assert.equal(r2.status, 403);\n"
                "const r3 = await mod.default.fetch(new Request('https://link-drill.monoid.build/api/v1/me'), env, {});\n"
                "assert.equal(r3.status, 403);\n"
                "assert.deepEqual(await r3.json(), { code: 'drill_gate_denied' });\n"
                "const r4 = await mod.default.fetch(new Request('https://link-drill.monoid.build/api/v1/me', { headers: { 'x-pitr-drill-gate': 'wrong' } }), env, {});\n"
                "assert.equal(r4.status, 403);\n"
                "const r5 = await mod.default.fetch(new Request('https://link-drill.monoid.build/api/v1/me', { headers: { 'x-pitr-drill-gate': 'g'.repeat(64) } }), { DRILL_GATE_TOKEN: '' }, {});\n"
                "assert.equal(r5.status, 403);\n"
                "const r6 = await mod.default.fetch(new Request('https://link-drill.monoid.build/api/v1/auth/register', { method: 'POST', headers: { 'X-PITR-Drill-Gate': 'g'.repeat(64) } }), env, {});\n"
                "assert.equal(r6.status, 201);\n"
                "console.log('DRILL_ENTRY_OK');\n"
            )
            done = subprocess.run(
                ["node", "--input-type=module", "-e", js_check],
                cwd=root,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertIn("DRILL_ENTRY_OK", done.stdout)

    def test_set_drill_secret_uses_stdin_only_and_allowlist(self):
        for name in ("PITR_ADMIN_TOKEN", "DRILL_GATE_TOKEN"):
            secret = "a" * 64
            captured = {}

            def fake_run(cmd, **kwargs):
                captured["cmd"] = cmd
                captured["input"] = kwargs.get("input")
                return mock.Mock(returncode=0, stdout="Success", stderr="")

            with tempfile.TemporaryDirectory() as tmp, mock.patch.object(drill.subprocess, "run", side_effect=fake_run):
                drill.set_drill_secret(name, secret, cfg_path=Path(tmp) / "w.json", cwd=Path(tmp), env={})
            self.assertEqual(captured["cmd"][-3], name)
            self.assertEqual(captured["input"], secret)
            self.assertNotIn(secret, " ".join(captured["cmd"]))

        with tempfile.TemporaryDirectory() as tmp, self.assertRaises(SystemExit):
            drill.set_drill_secret("OTHER_SECRET", "a" * 64, cfg_path=Path(tmp) / "w.json", cwd=Path(tmp), env={})

    def test_predeploy_collision_checks_domain_and_dns(self):
        with mock.patch.object(drill, "list_cloudflare_custom_domains", return_value=[]), \
                mock.patch.object(drill, "list_cloudflare_dns_records", return_value=[]):
            drill.assert_drill_domain_unclaimed("0" * 32, "z1", "tok")

        with mock.patch.object(
            drill,
            "list_cloudflare_custom_domains",
            return_value=[{"id": "d1", "hostname": "link-drill.monoid.build", "service": "monoid-link-server"}],
        ), mock.patch.object(drill, "list_cloudflare_dns_records", return_value=[]):
            with self.assertRaises(SystemExit):
                drill.assert_drill_domain_unclaimed("0" * 32, "z1", "tok")

        with mock.patch.object(drill, "list_cloudflare_custom_domains", return_value=[]), \
                mock.patch.object(
                    drill,
                    "list_cloudflare_dns_records",
                    return_value=[{"id": "r1", "name": "link-drill.monoid.build", "type": "CNAME"}],
                ):
            with self.assertRaises(SystemExit):
                drill.assert_drill_domain_unclaimed("0" * 32, "z1", "tok")

    def test_delete_drill_worker_verifies_worker_domain_and_dns_absence(self):
        cmds = []

        def fake_run(cmd, **_kwargs):
            cmds.append(cmd)
            return mock.Mock(returncode=0, stdout="Deleted", stderr="")

        # 1. Clean deletion verifies all 3 layers.
        stdout_ok = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp, \
                redirect_stdout(stdout_ok), \
                mock.patch.object(drill.subprocess, "run", side_effect=fake_run), \
                mock.patch.object(drill, "list_cloudflare_worker_names", return_value=["monoid-link-server"]), \
                mock.patch.object(drill, "list_cloudflare_custom_domains", return_value=[]), \
                mock.patch.object(drill, "list_cloudflare_dns_records", return_value=[]):
            drill.delete_drill_worker(account_id="0" * 32, zone_id="z1", token="tok", env={}, cwd=Path(tmp))
        self.assertEqual(cmds[0][-4:], ["delete", "--name", "monoid-link-pitr-drill", "--force"])
        self.assertIn("Verified cleanup [1/3]", stdout_ok.getvalue())
        self.assertIn("Verified cleanup [2/3]", stdout_ok.getvalue())
        self.assertIn("Verified cleanup [3/3]", stdout_ok.getvalue())

        # 2. Residual domain (owned by drill Worker) is explicitly deleted; residual DNS is NEVER deleted
        #    directly — we wait for Cloudflare to auto-reclaim it and pass once it disappears.
        cf_deletes = []

        def fake_cf(_url, _token, *, method="GET", label=""):
            if method == "DELETE":
                cf_deletes.append(label)
            return {"success": True, "result": []}

        dom_seq = iter([
            [{"id": "dom-1", "hostname": "link-drill.monoid.build", "service": "monoid-link-pitr-drill"}],
            [],
        ])
        dns_seq = iter([
            [{"id": "dns-1", "name": "link-drill.monoid.build", "type": "AAAA"}],
            [{"id": "dns-1", "name": "link-drill.monoid.build", "type": "AAAA"}],
            [],
        ])
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(drill.subprocess, "run", side_effect=fake_run), \
                mock.patch.object(drill, "_cf_api_json", side_effect=fake_cf), \
                mock.patch.object(drill, "list_cloudflare_worker_names", return_value=["monoid-link-server"]), \
                mock.patch.object(drill, "list_cloudflare_custom_domains", side_effect=lambda *_: next(dom_seq)), \
                mock.patch.object(drill, "list_cloudflare_dns_records", side_effect=lambda *_: next(dns_seq)):
            drill.delete_drill_worker(
                account_id="0" * 32,
                zone_id="z1",
                token="tok",
                env={},
                cwd=Path(tmp),
                dns_wait_attempts=3,
                dns_wait_interval=0.0,
            )
        self.assertEqual(cf_deletes, ["DELETE workers/domains/dom-1"])

        # 3. Fails and never deletes a custom domain owned by another Worker.
        cf_deletes_other = []
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(drill.subprocess, "run", side_effect=fake_run), \
                mock.patch.object(drill, "_cf_api_json", side_effect=lambda *a, **kw: cf_deletes_other.append(kw)), \
                mock.patch.object(drill, "list_cloudflare_worker_names", return_value=[]), \
                mock.patch.object(
                    drill,
                    "list_cloudflare_custom_domains",
                    return_value=[{"id": "dom-x", "hostname": "link-drill.monoid.build", "service": "other-worker"}],
                ), \
                mock.patch.object(drill, "list_cloudflare_dns_records", return_value=[]):
            with self.assertRaises(SystemExit):
                drill.delete_drill_worker(account_id="0" * 32, zone_id="z1", token="tok", env={}, cwd=Path(tmp), dns_wait_interval=0.0)
        self.assertEqual(cf_deletes_other, [])

        # 4. Fails if any of Worker / domain / DNS remains after cleanup — and NEVER calls DELETE dns_records.
        for label, workers_left, doms_left, dns_left in (
            ("worker remains", ["monoid-link-pitr-drill"], [], []),
            ("domain remains", [], [{"id": "dom-1", "hostname": "link-drill.monoid.build", "service": "monoid-link-pitr-drill"}], []),
            ("dns remains", [], [], [{"id": "dns-1", "name": "link-drill.monoid.build", "type": "AAAA"}]),
        ):
            deletes_seen = []

            def fake_cf_track(_url, _token, *, method="GET", label=""):
                if method == "DELETE":
                    deletes_seen.append(label)
                return {"success": True, "result": []}

            with self.subTest(label=label), \
                    tempfile.TemporaryDirectory() as tmp, \
                    mock.patch.object(drill.subprocess, "run", side_effect=fake_run), \
                    mock.patch.object(drill, "_cf_api_json", side_effect=fake_cf_track), \
                    mock.patch.object(drill, "list_cloudflare_worker_names", return_value=workers_left), \
                    mock.patch.object(drill, "list_cloudflare_custom_domains", return_value=doms_left), \
                    mock.patch.object(drill, "list_cloudflare_dns_records", return_value=dns_left):
                with self.assertRaises(SystemExit):
                    drill.delete_drill_worker(
                        account_id="0" * 32,
                        zone_id="z1",
                        token="tok",
                        env={},
                        cwd=Path(tmp),
                        dns_wait_attempts=2,
                        dns_wait_interval=0.0,
                    )
            self.assertFalse(any("dns_records" in d for d in deletes_seen), deletes_seen)

    def test_cbor_is_the_deterministic_one(self):
        # (RFC 8949, appendix A)
        for value, said in ((23, "17"), (24, "1818"), (1000, "1903e8"), (1000000, "1a000f4240"), (1000000000000, "1b000000e8d4a51000"),
                            (b"\1\2\3\4", "4401020304"), ("\u6c34", "63e6b0b4"), ({"b": 1, "aa": 2, "a": 3}, "a3616103616201626161" + "02")):
            self.assertEqual(drill.cbor(value).hex(), said)

    def test_run_pitr_drill_happy_path_gate_and_fail_closed_cases(self):
        gate_tok = "g" * 64
        signed = []

        def make_fake_http(*, restore_status=200, post_seqs=(1,), owner_locked_status=409, agent_status=410):
            calls = []
            seq_counter = {"list": 0, "post": 0}
            cid = ""  # (the drill makes it)
            lid = "22222222-2222-4222-8222-222222222222"
            uid = "33333333-3333-4333-8333-333333333333"
            unlocked = {"v": False}
            bm_counter = {"n": 0}
            restored_with = []
            signed.clear()

            def fake_http(url, *, method="GET", headers=None, body=None, timeout=30):
                nonlocal cid
                _ = timeout
                hdrs = {k.lower(): v for k, v in (headers or {}).items()}
                calls.append((method, url, hdrs.get("x-pitr-drill-gate")))
                if url.endswith("/healthz"):
                    return 200, "application/json", b'{"ok":true}', ""
                if hdrs.get("x-pitr-drill-gate") != gate_tok:
                    return 403, "application/json", b'{"code":"drill_gate_denied"}', ""
                if url.endswith("/api/v1/me") and method == "GET":
                    return 401, "application/json", b'{"code":"unauthorized"}', ""
                if url.endswith("/api/v1/auth/register"):
                    return 201, "application/json", json.dumps({"user_id": uid, "session_token": "mlk_s1.test"}).encode(), ""
                if url.endswith("/api/v1/me/keychain/entries"):
                    signed.append(json.loads(body))
                    return 201, "application/json", b"{}", ""
                if url.endswith("/api/v1/channels") and method == "POST":
                    cid = json.loads(body)["channel_id"]
                    signed.append(json.loads(body)["roster_entry"])
                    return 201, "application/json", json.dumps({
                        "channel_id": cid, "roster_head": signed[-1]["entry_hash"], "roster_seq": 0, "current_epoch": 1,
                    }).encode(), ""
                if url.endswith(f"/internal/pitr/channels/{cid}/bookmark"):
                    bm_counter["n"] += 1
                    return 200, "application/json", json.dumps({"bookmark": f"bm-{bm_counter['n']}"}).encode(), ""
                if url.endswith(f"/api/v1/channels/{cid}/links") and method == "POST":
                    return 201, "application/json", json.dumps({"link_id": lid}).encode(), ""
                if url.endswith(f"/api/v1/links/{lid}/redeem"):
                    return 200, "application/json", b"{}", ""
                if url.endswith(f"/api/v1/channels/{cid}/links/{lid}/admit"):
                    signed.append(json.loads(body)["roster_entry"])
                    return 200, "application/json", b"{}", ""
                if f"/api/v1/channels/{cid}/envelopes?" in url and method == "GET":
                    if hdrs.get("x-monoid-actor-kind") == "agent":
                        return 200, "application/json", json.dumps({"tail": [{"seq": 1}]}).encode(), ""
                    seq_counter["list"] += 1
                    seqs = [1, 2] if seq_counter["list"] == 1 else list(post_seqs)
                    return 200, "application/json", json.dumps({"tail": [{"seq": s} for s in seqs]}).encode(), ""
                if url.endswith(f"/internal/pitr/channels/{cid}/restore"):
                    if body:
                        restored_with.append(json.loads(body.decode("utf-8")).get("bookmark"))
                    if restore_status == 504:
                        return 504, "application/json", b'{"code":"outcome_unknown"}', ""
                    return restore_status, "application/json", b'{"restored":true,"locked":true}', ""
                if url.endswith(f"/internal/pitr/channels/{cid}/unlock"):
                    assert hdrs.get("authorization") == "Bearer mlk_s1.test"
                    unlocked["v"] = True
                    return 200, "application/json", b'{"pitr_locked":false}', ""
                if url.endswith(f"/api/v1/channels/{cid}") and method == "GET":
                    return 200, "application/json", json.dumps({
                        "current_epoch": 1, "roster_seq": 0, "next_seq": 2,
                    }).encode(), ""
                if url.endswith(f"/api/v1/channels/{cid}/envelopes") and method == "POST":
                    seq_counter["post"] += 1
                    if hdrs.get("x-monoid-actor-kind") == "agent":
                        return agent_status, "application/json", b'{"code":"revoked"}', ""
                    if seq_counter["post"] == 1:
                        return 201, "application/json", b'{"seq":1}', ""
                    if seq_counter["post"] == 2:
                        return 201, "application/json", b'{"seq":2}', ""
                    if not unlocked["v"]:
                        return owner_locked_status, "application/json", b'{"code":"pitr_locked"}', ""
                    return 201, "application/json", b'{"seq":2}', ""
                raise AssertionError(f"unexpected {method} {url}")

            return calls, fake_http, restored_with

        # Happy path: /healthz no gate, then 3 consecutive dual /api/v1/me probes (no gate -> 403, with gate -> 401),
        # then all remaining calls carry gate_tok, /admit < 3x /bookmark < 1x /restore (using bm-3).
        calls, fake_http, restored_with = make_fake_http()
        with mock.patch.object(drill, "_drill_http_request", side_effect=fake_http):
            res = drill.run_pitr_drill("https://link-drill.monoid.build", "x" * 64, gate_token=gate_tok, wait_interval=0.0)
        self.assertEqual(res["pre_seqs"], [1, 2])
        self.assertEqual(res["post_seqs"], [1])
        self.assertIsNone(calls[0][2])  # GET /healthz
        for k in range(3):
            no_hdr_call = calls[1 + 2 * k]
            with_hdr_call = calls[2 + 2 * k]
            self.assertTrue(no_hdr_call[1].endswith("/api/v1/me") and no_hdr_call[2] is None)
            self.assertTrue(with_hdr_call[1].endswith("/api/v1/me") and with_hdr_call[2] == gate_tok)
        self.assertTrue(all(g == gate_tok for _, _, g in calls[7:]))
        admit_idx = next(i for i, (_, u, _) in enumerate(calls) if u.endswith("/admit"))
        bm_idxs = [i for i, (_, u, _) in enumerate(calls) if u.endswith("/bookmark")]
        restore_idx = next(i for i, (_, u, _) in enumerate(calls) if u.endswith("/restore"))
        self.assertEqual(len(bm_idxs), 3)
        self.assertLess(admit_idx, bm_idxs[0])
        self.assertLess(bm_idxs[-1], restore_idx)
        self.assertEqual(restored_with, ["bm-3"])

        # Each entry says in its signed bytes what the request says beside them, and is signed by the drill's device.
        genesis, create, admit = signed
        self.assertEqual([e["kind"] for e in signed], ["genesis", "channel.create", "agent.admit"])
        for entry in signed:
            raw = drill._b64u_decode(entry["entry_b64"])
            self.assertEqual(entry["entry_hash"], drill._sha256_b64u(raw))
            fields = read_cbor(raw)
            self.assertEqual(drill.cbor(fields), raw)
            sig = fields.pop("sig")
            domain = b"monoid.link/person-entry/v1\0" if entry is genesis else b"monoid.link/roster-entry/v1\0"
            self.assertTrue(signature_holds(genesis["pk_device_sign"], domain + drill.cbor(fields), sig))
            self.assertEqual((fields["kind"], drill._b64u(fields["prev_hash"])), (entry["kind"], entry["prev_hash"]))
            self.assertEqual(fields["seq" if entry is genesis else "roster_seq"], entry["seq" if entry is genesis else "roster_seq"])
            if entry is not genesis:
                self.assertEqual(str(uuid.UUID(bytes=fields["channel_id"])), calls[bm_idxs[0]][1].split("/")[-2])
                self.assertEqual(drill._b64u(fields["actor_root_id"]), genesis["root_id"])

        # 504 outcome_unknown must fail immediately without retrying /restore.
        calls_504, fake_504, _ = make_fake_http(restore_status=504)
        with mock.patch.object(drill, "_drill_http_request", side_effect=fake_504):
            with self.assertRaises(SystemExit):
                drill.run_pitr_drill("https://link-drill.monoid.build", "x" * 64, gate_token=gate_tok, wait_interval=0.0)
        self.assertEqual(sum(1 for _, u, _ in calls_504 if u.endswith("/restore")), 1)

        # seq=2 still present after restore must fail.
        _, fake_no_rb, _ = make_fake_http(post_seqs=(1, 2))
        with mock.patch.object(drill, "_drill_http_request", side_effect=fake_no_rb):
            with self.assertRaises(SystemExit):
                drill.run_pitr_drill("https://link-drill.monoid.build", "x" * 64, gate_token=gate_tok, wait_interval=0.0)

        # Formal step encountering HTML 5xx must fail immediately without retry (default _api_json stays strict).
        reg_hits = {"n": 0}

        def fake_formal_html_502(url, *, method="GET", headers=None, body=None, timeout=30):
            if url.endswith("/api/v1/auth/register"):
                reg_hits["n"] += 1
                return 502, "text/html", b"<html><title>Bad Gateway</title><body>RAW_502_HTML</body></html>", ""
            return fake_http(url, method=method, headers=headers, body=body, timeout=timeout)

        stderr_502 = io.StringIO()
        with mock.patch.object(drill, "_drill_http_request", side_effect=fake_formal_html_502), \
                redirect_stderr(stderr_502), self.assertRaises(SystemExit):
            drill.run_pitr_drill("https://link-drill.monoid.build", "x" * 64, gate_token=gate_tok, wait_interval=0.0)
        self.assertEqual(reg_hits["n"], 1)
        self.assertIn("502", stderr_502.getvalue())
        self.assertIn("Bad Gateway", stderr_502.getvalue())
        self.assertNotIn("RAW_502_HTML", stderr_502.getvalue())

    def test_no_redirect_and_concise_non_json_error(self):
        target_hits = {"n": 0}

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_GET(self):
                if self.path == "/healthz":
                    self.send_response(302)
                    self.send_header("Location", "https://example-access.cloudflareaccess.com/login?secret=xyz123")
                    self.send_header("Content-Type", "text/html")
                    self.end_headers()
                    self.wfile.write(b"<html><head><title>Login</title></head><body>RAW_HTML_SECRET</body></html>")
                    return
                if self.path == "/login":
                    target_hits["n"] += 1
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b"{}")
                    return
                if self.path == "/local-redir":
                    self.send_response(302)
                    self.send_header("Location", f"http://127.0.0.1:{srv.server_port}/login?tok=nope")
                    self.end_headers()
                    return
                if self.path == "/html":
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.end_headers()
                    self.wfile.write(b"<html><head><title>Sign in &amp; Access</title></head><body>SECRET_BODY_DUMP</body></html>")
                    return
                self.send_response(404)
                self.end_headers()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            base = f"http://127.0.0.1:{srv.server_port}"

            stderr_local = io.StringIO()
            with redirect_stderr(stderr_local), self.assertRaises(SystemExit):
                drill._wait_ready(base, max_attempts=5, interval_seconds=0.0)
            err1 = stderr_local.getvalue()
            self.assertIn("302", err1)
            self.assertIn("example-access.cloudflareaccess.com", err1)
            self.assertNotIn("secret=xyz123", err1)
            self.assertNotIn("RAW_HTML_SECRET", err1)
            self.assertNotIn("<html>", err1)

            stderr_same = io.StringIO()
            with redirect_stderr(stderr_same), self.assertRaises(SystemExit):
                drill._api_json(base, "GET", "/local-redir")
            self.assertEqual(target_hits["n"], 0)
            self.assertIn("302", stderr_same.getvalue())
            self.assertIn("127.0.0.1", stderr_same.getvalue())
            self.assertNotIn("tok=nope", stderr_same.getvalue())

            stderr_html = io.StringIO()
            with redirect_stderr(stderr_html), self.assertRaises(SystemExit):
                drill._api_json(base, "GET", "/html")
            err_html = stderr_html.getvalue()
            self.assertIn("200", err_html)
            self.assertIn("Sign in & Access", err_html)
            self.assertNotIn("SECRET_BODY_DUMP", err_html)
            self.assertNotIn("<html>", err_html)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_wait_gate_enforced_checks_reject_and_allow_three_times(self):
        gate_tok = "g" * 64
        # Simulate stale isolate returning 403 on valid gate header during attempt 2, resetting streak.
        with_hdr_responses = iter([
            (401, "application/json", b'{"code":"unauthorized"}', ""),
            (403, "application/json", b'{"code":"drill_gate_denied"}', ""),
            (401, "application/json", b'{"code":"unauthorized"}', ""),
            (401, "application/json", b'{"code":"unauthorized"}', ""),
            (401, "application/json", b'{"code":"unauthorized"}', ""),
        ])
        calls = []

        def fake_gate(_url, *, headers=None, **_kwargs):
            hdr = {k.lower(): v for k, v in (headers or {}).items()}.get("x-pitr-drill-gate")
            calls.append(hdr)
            if hdr is None:
                return 403, "application/json", b'{"code":"drill_gate_denied"}', ""
            return next(with_hdr_responses)

        with mock.patch.object(drill, "_drill_http_request", side_effect=fake_gate):
            drill._wait_gate_enforced("https://link-drill.monoid.build", gate_tok, max_attempts=6, interval_seconds=0.0)
        self.assertEqual(len(calls), 10)  # 5 pairs (no-hdr, with-hdr)

        # Always-stale isolate returning 403 even with valid gate header must fail.
        with mock.patch.object(
            drill,
            "_drill_http_request",
            return_value=(403, "application/json", b'{"code":"drill_gate_denied"}', ""),
        ):
            with self.assertRaises(SystemExit):
                drill._wait_gate_enforced("https://link-drill.monoid.build", gate_tok, max_attempts=3, interval_seconds=0.0)

        # Verify default _wait_ready deadline is 180s and per-request timeout is capped to remaining time.
        import inspect
        self.assertEqual(inspect.signature(drill._wait_ready).parameters["deadline_seconds"].default, 180.0)
        self.assertEqual(inspect.signature(drill._wait_gate_enforced).parameters["deadline_seconds"].default, 75.0)
        self.assertEqual(inspect.signature(drill._wait_bookmark).parameters["deadline_seconds"].default, 75.0)

        # _wait_ready retries HTML 522 and HTML 404 then succeeds on 200 JSON.
        ready_seq = iter([
            (522, "text/html", b"<html><title>Connection timed out</title><body>RAW</body></html>", ""),
            (404, "text/html", b"<html><title>Not Found</title><body>RAW</body></html>", ""),
            (200, "application/json", b'{"ok":true}', ""),
        ])
        ready_calls = []

        def fake_ready(*_args, **kwargs):
            ready_calls.append(kwargs.get("timeout"))
            return next(ready_seq)

        with mock.patch.object(drill, "_drill_http_request", side_effect=fake_ready):
            drill._wait_ready("https://link-drill.monoid.build", interval_seconds=0.0)
        self.assertEqual(len(ready_calls), 3)

        # _wait_ready fails immediately on attempt 1 for 200 HTML login page (no retry).
        html_200_calls = {"n": 0}

        def fake_html_200(*_args, **_kwargs):
            html_200_calls["n"] += 1
            return 200, "text/html", b"<html><title>Sign in</title><body>SECRET_LOGIN</body></html>", ""

        stderr_200 = io.StringIO()
        with mock.patch.object(drill, "_drill_http_request", side_effect=fake_html_200), \
                redirect_stderr(stderr_200), self.assertRaises(SystemExit):
            drill._wait_ready("https://link-drill.monoid.build", interval_seconds=0.0)
        self.assertEqual(html_200_calls["n"], 1)
        self.assertIn("Sign in", stderr_200.getvalue())
        self.assertNotIn("SECRET_LOGIN", stderr_200.getvalue())

        # _wait_ready stops at the 180s monotonic deadline and caps each request timeout to remaining time.
        clock_r = {"t": 100.0}
        timeouts_r = []

        def fake_mono_r():
            return clock_r["t"]

        def fake_sleep_r(secs):
            clock_r["t"] += secs

        def fake_timeout_r(*_args, **kwargs):
            to = kwargs["timeout"]
            timeouts_r.append(to)
            clock_r["t"] += to
            raise TimeoutError("timed out")

        with mock.patch.object(drill.time, "monotonic", side_effect=fake_mono_r), \
                mock.patch.object(drill.time, "sleep", side_effect=fake_sleep_r), \
                mock.patch.object(drill, "_drill_http_request", side_effect=fake_timeout_r):
            with self.assertRaises(SystemExit):
                drill._wait_ready("https://link-drill.monoid.build", interval_seconds=5.0)
        self.assertEqual(timeouts_r, [30.0, 30.0, 30.0, 30.0, 30.0, 5.0])
        self.assertEqual(clock_r["t"], 280.0)

        # _wait_gate_enforced resets streak on HTML 5xx and OSError, then passes after 3 consecutive OK.
        gate_seq = iter([
            (403, "application/json", b'{"code":"drill_gate_denied"}', ""),
            (401, "application/json", b'{"code":"unauthorized"}', ""),
            (502, "text/html", b"<html><title>Bad Gateway</title><body>RAW</body></html>", ""),
            (403, "application/json", b'{"code":"drill_gate_denied"}', ""),
            (401, "application/json", b'{"code":"unauthorized"}', ""),
            OSError("connection reset"),
            (403, "application/json", b'{"code":"drill_gate_denied"}', ""),
            (401, "application/json", b'{"code":"unauthorized"}', ""),
            (403, "application/json", b'{"code":"drill_gate_denied"}', ""),
            (401, "application/json", b'{"code":"unauthorized"}', ""),
            (403, "application/json", b'{"code":"drill_gate_denied"}', ""),
            (401, "application/json", b'{"code":"unauthorized"}', ""),
        ])

        def fake_gate_transient(*_args, **_kwargs):
            item = next(gate_seq)
            if isinstance(item, Exception):
                raise item
            return item

        with mock.patch.object(drill, "_drill_http_request", side_effect=fake_gate_transient):
            drill._wait_gate_enforced("https://link-drill.monoid.build", gate_tok, max_attempts=10, interval_seconds=0.0)

        # _wait_gate_enforced stops at 75s monotonic deadline instead of exhausting all 15 attempts.
        clock_g = {"t": 0.0}
        timeouts_g = []

        def fake_timeout_g(*_args, **kwargs):
            to = kwargs["timeout"]
            timeouts_g.append(to)
            clock_g["t"] += to
            raise TimeoutError("timed out")

        with mock.patch.object(drill.time, "monotonic", side_effect=lambda: clock_g["t"]), \
                mock.patch.object(drill.time, "sleep", side_effect=lambda s: clock_g.__setitem__("t", clock_g["t"] + s)), \
                mock.patch.object(drill, "_drill_http_request", side_effect=fake_timeout_g):
            with self.assertRaises(SystemExit):
                drill._wait_gate_enforced("https://link-drill.monoid.build", gate_tok, max_attempts=15, interval_seconds=5.0)
        self.assertEqual(timeouts_g, [30.0, 30.0, 5.0])
        self.assertLess(len(timeouts_g), 15)
        self.assertEqual(clock_g["t"], 75.0)

    def test_wait_bookmark_requires_three_consecutive_ok(self):
        seq = [
            (200, "application/json", b'{"bookmark":"bm-1"}', ""),
            (404, "application/json", b'{"code":"not_found"}', ""),
            (200, "application/json", b'{"bookmark":"bm-3"}', ""),
            (200, "application/json", b'{"bookmark":"bm-4"}', ""),
            (200, "application/json", b'{"bookmark":"bm-5"}', ""),
        ]
        idx = {"i": 0}

        def fake_seq(*_args, **_kwargs):
            out = seq[idx["i"]]
            idx["i"] += 1
            return out

        with mock.patch.object(drill, "_drill_http_request", side_effect=fake_seq):
            got = drill._wait_bookmark("https://link-drill.monoid.build", "cid", "tok", gate_token="g" * 64, max_attempts=6, interval_seconds=0.0)
        self.assertEqual(got, "bm-5")
        self.assertEqual(idx["i"], 5)

        seq_fail = [
            (200, "application/json", b'{"bookmark":"bm-1"}', ""),
            (200, "application/json", b'{"bookmark":"bm-2"}', ""),
            (404, "application/json", b'{"code":"not_found"}', ""),
        ]
        idx2 = {"i": 0}

        def fake_fail(*_args, **_kwargs):
            out = seq_fail[idx2["i"]]
            idx2["i"] += 1
            return out

        with mock.patch.object(drill, "_drill_http_request", side_effect=fake_fail):
            with self.assertRaises(SystemExit):
                drill._wait_bookmark("https://link-drill.monoid.build", "cid", "tok", gate_token="g" * 64, max_attempts=3, interval_seconds=0.0)
        self.assertEqual(idx2["i"], 3)

        calls_302 = {"n": 0}

        def fake_302(*_args, **_kwargs):
            calls_302["n"] += 1
            return 302, "text/html", b"<html><title>Access</title><body>HTML</body></html>", "https://access.example/login"

        stderr_302 = io.StringIO()
        with mock.patch.object(drill, "_drill_http_request", side_effect=fake_302), \
                redirect_stderr(stderr_302), self.assertRaises(SystemExit):
            drill._wait_bookmark("https://link-drill.monoid.build", "cid", "tok", gate_token="g" * 64, max_attempts=5, interval_seconds=0.0)
        self.assertEqual(calls_302["n"], 1)
        self.assertIn("access.example", stderr_302.getvalue())
        self.assertNotIn("HTML", stderr_302.getvalue())

        # HTML 5xx and HTTPException reset streak and retry until 3 consecutive OK.
        bm_transient = iter([
            (200, "application/json", b'{"bookmark":"bm-a"}', ""),
            (503, "text/html", b"<html><title>Unavailable</title><body>RAW</body></html>", ""),
            (200, "application/json", b'{"bookmark":"bm-b"}', ""),
            http.client.RemoteDisconnected("peer closed"),
            (200, "application/json", b'{"bookmark":"bm-c"}', ""),
            (200, "application/json", b'{"bookmark":"bm-d"}', ""),
            (200, "application/json", b'{"bookmark":"bm-e"}', ""),
        ])

        def fake_bm_transient(*_args, **_kwargs):
            item = next(bm_transient)
            if isinstance(item, Exception):
                raise item
            return item

        with mock.patch.object(drill, "_drill_http_request", side_effect=fake_bm_transient):
            got_t = drill._wait_bookmark(
                "https://link-drill.monoid.build", "cid", "tok", gate_token="g" * 64, max_attempts=10, interval_seconds=0.0
            )
        self.assertEqual(got_t, "bm-e")

        # Stops at 75s monotonic deadline instead of exhausting all 15 attempts.
        clock_b = {"t": 0.0}
        timeouts_b = []

        def fake_timeout_b(*_args, **kwargs):
            to = kwargs["timeout"]
            timeouts_b.append(to)
            clock_b["t"] += to
            raise TimeoutError("timed out")

        with mock.patch.object(drill.time, "monotonic", side_effect=lambda: clock_b["t"]), \
                mock.patch.object(drill.time, "sleep", side_effect=lambda s: clock_b.__setitem__("t", clock_b["t"] + s)), \
                mock.patch.object(drill, "_drill_http_request", side_effect=fake_timeout_b):
            with self.assertRaises(SystemExit):
                drill._wait_bookmark(
                    "https://link-drill.monoid.build", "cid", "tok", gate_token="g" * 64, max_attempts=15, interval_seconds=5.0
                )
        self.assertEqual(timeouts_b, [30.0, 30.0, 5.0])
        self.assertLess(len(timeouts_b), 15)
        self.assertEqual(clock_b["t"], 75.0)

    def test_workflow_isolation_and_always_cleanup(self):
        wf = (REPO_ROOT / ".github" / "workflows" / "pitr-drill-link.yml").read_text(encoding="utf-8")
        self.assertIn("workflow_dispatch:", wf)
        self.assertIn("group: monoid-link-pitr-drill", wf)
        self.assertIn("PITR_ADMIN_TOKEN=\"$(openssl rand -hex 32)\"", wf)
        self.assertIn("DRILL_GATE_TOKEN=\"$(openssl rand -hex 32)\"", wf)
        self.assertIn("::add-mask::${PITR_ADMIN_TOKEN}", wf)
        self.assertIn("::add-mask::${DRILL_GATE_TOKEN}", wf)
        self.assertIn("if: always() && !inputs.dry_run", wf)
        self.assertIn("--cleanup-only", wf)
        self.assertIn("commit_sha:", wf)
        self.assertIn("dry_run:", wf)
        self.assertNotIn("worker_name", wf)
        self.assertNotIn("wrangler deploy", wf)
        self.assertNotIn("GITHUB_ENV", wf)
        self.assertNotIn("GITHUB_STEP_SUMMARY", wf)


if __name__ == "__main__":
    unittest.main()
