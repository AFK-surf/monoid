import copy
import hashlib
import importlib.util
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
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


class MonoidLinkPitrDrillTests(unittest.TestCase):
    def test_template_hardcoded_isolated_and_no_routes(self):
        cfg = drill.deploy.parse_jsonc_strict(drill.DEFAULT_TEMPLATE)
        drill.assert_exact_drill_template_config(cfg)
        drill.assert_no_collision(cfg, drill.deploy.CLOUD_DIR)
        self.assertEqual(cfg["name"], "monoid-link-pitr-drill")
        self.assertTrue(cfg["workers_dev"])
        self.assertNotIn("routes", cfg)
        self.assertNotIn("route", cfg)
        self.assertNotIn("ratelimits", cfg)
        self.assertEqual(cfg["vars"]["MONOID_LINK_ENV"], "development")
        self.assertEqual(cfg["vars"]["MONOID_LINK_ALLOW_PASSWORD_AUTH"], "true")
        self.assertEqual(cfg["vars"]["ALLOW_TEST_HOOKS"], "false")
        self.assertNotIn("PITR_ADMIN_TOKEN", cfg["vars"])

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
            self.assertIn('"workers_dev": true', output)
            self.assertNotIn('"routes"', output)
            self.assertNotIn('"ratelimits"', output)
            self.assertNotIn('"account_id"', output)
            self.assertIn("env.USERS (UserDO)", output)
            self.assertNotIn("env.CONNECT_RATE_LIMITER", output)
            self.assertNotIn("env.PAIR_RATE_LIMITER", output)
            self.assertIn("--dry-run: exiting now.", output)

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
        mutations.append(("routes added", c))

        c = copy.deepcopy(base)
        c["ratelimits"] = [{"name": "CONNECT_RATE_LIMITER", "namespace_id": "1001", "simple": {"limit": 120, "period": 60}}]
        mutations.append(("ratelimits added", c))

        c = copy.deepcopy(base)
        c["workers_dev"] = False
        mutations.append(("workers_dev disabled", c))

        c = copy.deepcopy(base)
        c["vars"]["MONOID_LINK_ENV"] = "production"
        mutations.append(("prod env var", c))

        c = copy.deepcopy(base)
        c["vars"]["PITR_ADMIN_TOKEN"] = "hardcoded"
        mutations.append(("secret in vars", c))

        c = copy.deepcopy(base)
        c["build"] = {"command": "echo nope"}
        mutations.append(("build key", c))

        for label, mutated in mutations:
            with self.subTest(label=label):
                with self.assertRaises(SystemExit):
                    drill.assert_exact_drill_template_config(mutated)

        # Direct collision guard checks.
        for bad_name in ("monoid-link-server", "stillfail-cloud", "stillfail-relay", "other-name"):
            with self.subTest(collision=bad_name):
                bad = copy.deepcopy(base)
                bad["name"] = bad_name
                with self.assertRaises(SystemExit):
                    drill.assert_no_collision(bad, drill.deploy.CLOUD_DIR)

    def test_parse_workers_dev_url_strict(self):
        ok_out = "Uploaded monoid-link-pitr-drill (1.2 sec)\n  https://monoid-link-pitr-drill.example-acct.workers.dev\n"
        self.assertEqual(
            drill.parse_workers_dev_url(ok_out),
            "https://monoid-link-pitr-drill.example-acct.workers.dev",
        )
        for bad in (
            "https://link.monoid.build",
            "https://monoid-link-server.example-acct.workers.dev",
            "http://monoid-link-pitr-drill.example-acct.workers.dev",
            "no url here",
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(SystemExit):
                    drill.parse_workers_dev_url(bad)

    def test_set_drill_secret_uses_stdin_only(self):
        secret = "a" * 64
        captured = {}

        def fake_run(cmd, **kwargs):
            captured["cmd"] = cmd
            captured["input"] = kwargs.get("input")
            return mock.Mock(returncode=0, stdout="Success", stderr="")

        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(drill.subprocess, "run", side_effect=fake_run):
            drill.set_drill_secret(secret, cfg_path=Path(tmp) / "w.json", cwd=Path(tmp), env={})
        self.assertEqual(captured["input"], secret)
        self.assertNotIn(secret, " ".join(captured["cmd"]))

    def test_delete_drill_worker_hardcoded_and_verifies_absence(self):
        cmds = []

        def fake_run(cmd, **_kwargs):
            cmds.append(cmd)
            return mock.Mock(returncode=0, stdout="Deleted", stderr="")

        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(drill.subprocess, "run", side_effect=fake_run), \
                mock.patch.object(drill, "list_cloudflare_worker_names", return_value=["monoid-link-server"]):
            drill.delete_drill_worker(account_id="0" * 32, token="tok", env={}, cwd=Path(tmp))
        self.assertEqual(cmds[0][-4:], ["delete", "--name", "monoid-link-pitr-drill", "--force"])

        # Fails if disposable Worker is still present after delete.
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(drill.subprocess, "run", side_effect=fake_run), \
                mock.patch.object(drill, "list_cloudflare_worker_names", return_value=["monoid-link-pitr-drill"]):
            with self.assertRaises(SystemExit):
                drill.delete_drill_worker(account_id="0" * 32, token="tok", env={}, cwd=Path(tmp))

    def test_run_pitr_drill_happy_path_and_fail_closed_cases(self):
        def make_fake_http(*, restore_status=200, post_seqs=(1,), owner_locked_status=409, agent_status=410):
            calls = []
            seq_counter = {"list": 0, "post": 0}
            cid = "11111111-1111-4111-8111-111111111111"
            lid = "22222222-2222-4222-8222-222222222222"
            uid = "33333333-3333-4333-8333-333333333333"
            unlocked = {"v": False}

            def fake_http(url, *, method="GET", headers=None, body=None, timeout=30):
                _ = (headers, body, timeout)
                calls.append((method, url))
                if url.endswith("/healthz"):
                    return 200, "application/json", b'{"ok":true}'
                if url.endswith("/api/v1/auth/register"):
                    return 201, "application/json", json.dumps({"user_id": uid, "session_token": "mlk_s1.test"}).encode()
                if url.endswith("/api/v1/me/keychain/entries"):
                    return 201, "application/json", b"{}"
                if url.endswith("/api/v1/channels") and method == "POST":
                    return 201, "application/json", json.dumps({
                        "channel_id": cid, "roster_head": "h0", "roster_seq": 0, "current_epoch": 1,
                    }).encode()
                if url.endswith(f"/internal/pitr/channels/{cid}/bookmark"):
                    return 200, "application/json", b'{"bookmark":"bm-123"}'
                if url.endswith(f"/api/v1/channels/{cid}/links") and method == "POST":
                    return 201, "application/json", json.dumps({"link_id": lid}).encode()
                if url.endswith(f"/api/v1/links/{lid}/redeem"):
                    return 200, "application/json", b"{}"
                if url.endswith(f"/api/v1/channels/{cid}/links/{lid}/admit"):
                    return 200, "application/json", b"{}"
                if f"/api/v1/channels/{cid}/envelopes?" in url and method == "GET":
                    if headers and headers.get("x-monoid-actor-kind") == "agent":
                        return 200, "application/json", json.dumps({"tail": [{"seq": 1}]}).encode()
                    seq_counter["list"] += 1
                    seqs = [1, 2] if seq_counter["list"] == 1 else list(post_seqs)
                    return 200, "application/json", json.dumps({"tail": [{"seq": s} for s in seqs]}).encode()
                if url.endswith(f"/internal/pitr/channels/{cid}/restore"):
                    if restore_status == 504:
                        return 504, "application/json", b'{"code":"outcome_unknown"}'
                    return restore_status, "application/json", b'{"restored":true,"locked":true}'
                if url.endswith(f"/internal/pitr/channels/{cid}/unlock"):
                    assert headers and headers.get("authorization") == "Bearer mlk_s1.test"
                    unlocked["v"] = True
                    return 200, "application/json", b'{"pitr_locked":false}'
                if url.endswith(f"/api/v1/channels/{cid}") and method == "GET":
                    return 200, "application/json", json.dumps({
                        "current_epoch": 1, "roster_seq": 0, "next_seq": 2,
                    }).encode()
                if url.endswith(f"/api/v1/channels/{cid}/envelopes") and method == "POST":
                    seq_counter["post"] += 1
                    if headers and headers.get("x-monoid-actor-kind") == "agent":
                        return agent_status, "application/json", b'{"code":"revoked"}'
                    if seq_counter["post"] == 1:
                        return 201, "application/json", b'{"seq":1}'
                    if seq_counter["post"] == 2:
                        return 201, "application/json", b'{"seq":2}'
                    if not unlocked["v"]:
                        return owner_locked_status, "application/json", b'{"code":"pitr_locked"}'
                    return 201, "application/json", b'{"seq":2}'
                raise AssertionError(f"unexpected {method} {url}")

            return calls, fake_http

        # Happy path: verify agent link admit happens strictly BEFORE bookmark capture.
        calls, fake_http = make_fake_http()
        with mock.patch.object(drill.deploy, "_http_request", side_effect=fake_http):
            res = drill.run_pitr_drill("https://monoid-link-pitr-drill.t.workers.dev", "x" * 64, wait_interval=0.0)
        self.assertEqual(res["pre_seqs"], [1, 2])
        self.assertEqual(res["post_seqs"], [1])
        admit_idx = next(i for i, (_, u) in enumerate(calls) if u.endswith("/admit"))
        bookmark_idx = next(i for i, (_, u) in enumerate(calls) if u.endswith("/bookmark"))
        restore_idx = next(i for i, (_, u) in enumerate(calls) if u.endswith("/restore"))
        self.assertLess(admit_idx, bookmark_idx)
        self.assertLess(bookmark_idx, restore_idx)

        # 504 outcome_unknown must fail immediately without retrying /restore.
        calls_504, fake_504 = make_fake_http(restore_status=504)
        with mock.patch.object(drill.deploy, "_http_request", side_effect=fake_504):
            with self.assertRaises(SystemExit):
                drill.run_pitr_drill("https://monoid-link-pitr-drill.t.workers.dev", "x" * 64, wait_interval=0.0)
        self.assertEqual(sum(1 for _, u in calls_504 if u.endswith("/restore")), 1)

        # seq=2 still present after restore must fail!
        _, fake_no_rb = make_fake_http(post_seqs=(1, 2))
        with mock.patch.object(drill.deploy, "_http_request", side_effect=fake_no_rb):
            with self.assertRaises(SystemExit):
                drill.run_pitr_drill("https://monoid-link-pitr-drill.t.workers.dev", "x" * 64, wait_interval=0.0)

    def test_workflow_isolation_and_always_cleanup(self):
        wf = (REPO_ROOT / ".github" / "workflows" / "pitr-drill-link.yml").read_text(encoding="utf-8")
        self.assertIn("workflow_dispatch:", wf)
        self.assertIn("group: monoid-link-pitr-drill", wf)
        self.assertIn("openssl rand -hex 32", wf)
        self.assertIn("::add-mask::", wf)
        self.assertIn("if: always() && !inputs.dry_run", wf)
        self.assertIn("--cleanup-only", wf)
        self.assertIn("commit_sha:", wf)
        self.assertIn("dry_run:", wf)
        self.assertNotIn("worker_name", wf)
        # Ensure live deploy job never references the production Worker or custom domain.
        self.assertNotIn("wrangler deploy", wf)
        self.assertNotIn("GITHUB_ENV", wf)
        self.assertNotIn("GITHUB_STEP_SUMMARY", wf)


if __name__ == "__main__":
    unittest.main()
