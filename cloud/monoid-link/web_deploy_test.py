import copy
import importlib.util
import io
import json
import os
import re
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from email.message import Message
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("monoid_link_web_deploy", HERE / "web_deploy.py")
assert SPEC and SPEC.loader
web = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(web)

COMMIT = "a" * 40
ACCOUNT = "0" * 32
WORKER = b"export default { fetch: (request, env) => env.ASSETS.fetch(request) };\n"
DIST = {
    "index.html": b"<!doctype html><title>monoid.link</title>",
    "join.html": b"<!doctype html><title>join</title>",
    "_headers": b"/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n",
    "assets/0123abcd/host.js": b"start();",
    "assets/0123abcd/host.js.br": b"\x0b\x03\x80start();\x03",
}
PAGE_HEADERS = {
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "strict-transport-security": "max-age=31536000",
    "content-security-policy": (
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' wss://monoid.link; "
        "object-src 'none'; frame-ancestors 'none'"
    ),
}


def pack(root: Path, dist: dict[str, bytes] = DIST, commit: str = COMMIT):
    source = root / "source"
    for rel, data in dist.items():
        (source / "dist" / rel).parent.mkdir(parents=True, exist_ok=True)
        (source / "dist" / rel).write_bytes(data)
    (source / "index.js").write_bytes(WORKER)
    return web.pack(source / "dist", source / "index.js", commit, root / "bundle")


class Site:
    """The site as it should answer, with some answers replaced."""

    def __init__(self, files, **changed):
        self.changed = changed
        self.asked = []
        self.asked_at = {}
        self.answers = {(web.SERVER_HEALTH, "identity"): (200, {}, b'{"ok":true}')}
        for path, status in web.ANSWERS:
            self.answers[web.SITE + path, "identity"] = (status, {}, b"{}")
        for rel, data in files.items():
            if rel.startswith("site/") and rel != "site/_headers":
                path, encoding = web.address(rel.removeprefix("site/"))
                headers = dict(PAGE_HEADERS) if path in ("/", "/join") else {}
                if encoding != "identity":
                    headers["content-encoding"] = encoding
                self.answers[web.SITE + path, encoding] = (200, headers, data)
        self.answers["http://monoid.link/join", "identity"] = (308, {"location": "https://monoid.link/join"}, b"")

    def get(self, url, encoding="identity"):
        self.asked.append(url)
        self.asked_at.setdefault(url, web.time.monotonic())
        status, headers, body = self.changed.get("answers", {}).get((url, encoding)) or self.answers[url, encoding]
        message = Message()
        for name, value in headers.items():
            message[name] = value
        return status, message, body


class WebDeployTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        clock = {"now": 0.0}
        self.clock = clock
        self.enterContext(mock.patch.object(web.time, "monotonic", side_effect=lambda: clock["now"]))
        self.enterContext(mock.patch.object(web.time, "sleep", side_effect=lambda s: clock.update(now=clock["now"] + s)))

    def refused(self, call, said: str):
        stderr = io.StringIO()
        with redirect_stderr(stderr), self.assertRaises(SystemExit) as stopped:
            call()
        self.assertNotEqual(stopped.exception.code, 0)
        self.assertRegex(stderr.getvalue(), said)

    def test_the_same_build_gives_the_same_manifest(self):
        first = pack(self.root / "one")
        self.assertEqual(first.manifest_sha256, pack(self.root / "two").manifest_sha256)
        self.assertEqual(first.files["site/index.html"], DIST["index.html"])
        self.assertEqual(first.files["worker/index.js"], WORKER)
        self.assertNotEqual(first.manifest_sha256, pack(self.root / "three", commit="b" * 40).manifest_sha256)
        other = pack(self.root / "four", {**DIST, "index.html": b"<!doctype html>"})
        self.assertNotEqual(first.manifest_sha256, other.manifest_sha256)

    def test_a_build_with_a_file_that_wrangler_acts_on_is_refused(self):
        for index, name in enumerate(("_redirects", "_worker.js", ".assetsignore", ".env", "assets/.x/host.js", "a b.js")):
            with self.subTest(name=name):
                self.refused(lambda: pack(self.root / str(index), {**DIST, name: b"x"}), "a file of this name")

    def test_a_build_that_misses_a_page_or_has_an_empty_file_is_refused(self):
        without = {rel: data for rel, data in DIST.items() if rel != "join.html"}
        self.refused(lambda: pack(self.root / "one", without), r"missing from the bundle: \['site/join.html'\]")
        self.refused(lambda: pack(self.root / "two", {**DIST, "index.html": b""}), "an empty file: site/index.html")

    def test_a_bundle_that_changed_after_it_was_packed_is_refused(self):
        def changed(change, said):
            root = self.root / str(len(list(self.root.iterdir())))
            pack(root)
            change(root / "bundle")
            self.refused(lambda: web.read_bundle(root / "bundle"), said)

        page = "site/index.html"
        changed(lambda at: (at / page).write_bytes(b"<" + DIST["index.html"][1:-1] + b"!"), f"not what the manifest says: {page}")
        changed(lambda at: (at / "site/more.js").write_bytes(b"more"), "do not name the same files.*site/more.js")
        changed(lambda at: (at / page).unlink(), "do not name the same files.*site/index.html")
        changed(lambda at: ((at / page).unlink(), (at / page).symlink_to("/etc/hostname")), f"not a plain file: {page}")
        changed(lambda at: (at / "manifest.json").unlink(), "no manifest.json")
        changed(lambda at: (at / "manifest.json").write_text("[]"), "must name the commit and the files")

    def test_only_the_build_that_was_tried_is_deployed(self):
        tried = pack(self.root)
        bundle = str(self.root / "bundle")
        with mock.patch.object(web, "deploy") as deployed, redirect_stdout(io.StringIO()):
            self.refused(lambda: web.main(["deploy", bundle]), "give the SHA-256 of the manifest that was tried")
            self.refused(lambda: web.main(["deploy", bundle, "--manifest-sha256", "f" * 64]), "not the build that was tried")
            deployed.assert_not_called()
            self.assertEqual(web.main(["deploy", bundle, "--manifest-sha256", tried.manifest_sha256]), 0)
        deployed.assert_called_once_with(tried, dry_run=False)

    def test_the_source_must_run_the_config_that_is_deployed(self):
        template = self.root / "wrangler.jsonc"
        source = copy.deepcopy({key: value for key, value in web.CONFIG.items() if key not in web.ONLY_HERE})
        source |= {"$schema": "x", "main": "src/index.ts"}
        source["assets"]["directory"] = "./dist"

        def check(config):
            template.write_text("// A comment.\n" + json.dumps(config, indent=2), encoding="utf-8")
            web.check_source(template)

        check(source)
        check({**source, "workers_dev": False})
        changes = {
            "name": "another",
            "compatibility_date": "2026-12-01",
            "workers_dev": True,
            "routes": [{"pattern": "monoid.link", "custom_domain": True}, {"pattern": "app.monoid.build", "custom_domain": True}],
            "assets": {"directory": "./dist", "binding": "ASSETS"},
            "services": [],
            "observability": {"enabled": True},
            "vars": {"A": "b"},
        }
        for key, value in changes.items():
            with self.subTest(key=key):
                self.refused(lambda: check({**source, key: value}), re.escape(key))

    def test_the_name_and_the_host_are_no_other_workers(self):
        web.shared.assert_no_collision_with_monoid_cloud(web.CONFIG)

    def deployed(self, bundle, site, **how):
        """What Wrangler was called with: (arguments, config, environment), and what the site was asked before it."""
        calls = []

        def run(args, *, cwd, env):
            config = json.loads(Path(args[args.index("--config") + 1]).read_text(encoding="utf-8"))
            served = web.files_under(Path(config["assets"]["directory"]))
            calls.append((args, config, env, served, Path(config["main"]).read_bytes(), list(site.asked)))
            return ""

        env = {"CLOUDFLARE_API_TOKEN": "token", "CLOUDFLARE_API_KEY": "another", "PATH": "/bin"}
        with mock.patch.object(web.shared, "run_wrangler", side_effect=run), \
                mock.patch.object(web.shared, "cf_account_id", return_value=ACCOUNT), \
                mock.patch.object(web, "get", side_effect=site.get), \
                mock.patch.dict(os.environ, env, clear=True), redirect_stdout(io.StringIO()):
            web.deploy(bundle, **how)
        self.assertEqual(len(calls), 1)
        return calls[0]

    def test_a_dry_run_has_no_credentials_and_asks_nobody(self):
        bundle = pack(self.root)
        site = Site(bundle.files)
        args, config, env, served, worker, _ = self.deployed(bundle, site, dry_run=True)
        self.assertIn("--dry-run", args)
        self.assertEqual(env, {"PATH": "/bin"})
        self.assertNotIn("account_id", config)
        self.assertEqual(served, DIST)
        self.assertEqual(worker, WORKER)
        self.assertEqual(site.asked, [])

    def test_the_pinned_wrangler_takes_the_config(self):
        stdout = io.StringIO()
        with redirect_stdout(stdout):
            web.deploy(pack(self.root), dry_run=True)
        for said in ("env.MONOID_LINK_SERVER (monoid-link-server#WebProxyEntrypoint)", "env.ASSETS", "--dry-run: exiting now."):
            self.assertIn(said, stdout.getvalue())
        self.assertNotIn("WARNING", stdout.getvalue())

    def test_a_deployment_asks_the_server_first_and_reads_every_file_back(self):
        bundle = pack(self.root)
        site = Site(bundle.files)
        args, config, env, _, _, asked_before = self.deployed(bundle, site, dry_run=False)
        self.assertNotIn("--dry-run", args)
        self.assertEqual(env, {"PATH": "/bin", "CLOUDFLARE_API_TOKEN": "token", "CLOUDFLARE_ACCOUNT_ID": ACCOUNT})
        expected = {key: value for key, value in web.CONFIG.items() if key != "assets"} | {"account_id": ACCOUNT}
        self.assertEqual({key: value for key, value in config.items() if key not in ("assets", "main")}, expected)
        self.assertEqual(asked_before, [web.SERVER_HEALTH])
        self.assertEqual(set(site.asked), {url for url, _ in site.answers})
        # (a name asked for before it is there is remembered as missing)
        self.assertGreaterEqual(min(at for url, at in site.asked_at.items() if "//monoid.link" in url), web.NAME_SECONDS)

    def test_a_server_that_is_down_stops_the_deployment(self):
        bundle = pack(self.root)
        site = Site(bundle.files, answers={(web.SERVER_HEALTH, "identity"): (503, {}, b"")})
        with mock.patch.object(web.shared, "run_wrangler") as wrangler:
            with mock.patch.object(web.shared, "cf_account_id", return_value=ACCOUNT), \
                    mock.patch.object(web, "get", side_effect=site.get):
                self.refused(lambda: web.deploy(bundle, dry_run=False), "answered 503")
            wrangler.assert_not_called()

    def checked(self, bundle, answers):
        with mock.patch.object(web, "get", side_effect=Site(bundle.files, answers=answers).get):
            web.until_right(web.site_checks(bundle.files), seconds=web.READY_SECONDS)

    def test_each_wrong_answer_of_the_site_is_found(self):
        bundle = pack(self.root)
        self.checked(bundle, {})
        page, js = f"{web.SITE}/", f"{web.SITE}/assets/0123abcd/host.js"
        body = DIST["index.html"]

        def page_with(**headers):
            said = {**PAGE_HEADERS, **{name.replace("_", "-"): value for name, value in headers.items()}}
            return 200, {name: value for name, value in said.items() if value}, body

        policy = PAGE_HEADERS["content-security-policy"]
        wrong = {
            "script added": ((page, "identity"), (200, PAGE_HEADERS, body + b"<script src=//x></script>"), "/ .* are not index.html"),
            "old asset": ((js, "identity"), (200, {}, b"old();"), "host.js .* are not assets"),
            "not compressed": ((js, "br"), (200, {}, DIST["assets/0123abcd/host.js"]), r"host.js \(br\)"),
            "no referrer rule": ((page, "identity"), page_with(referrer_policy=None), "referrer-policy"),
            "framed": ((page, "identity"), page_with(x_frame_options="SAMEORIGIN"), "x-frame-options"),
            "http stays": ((page, "identity"), page_with(strict_transport_security="max-age=60"), "https for half a year"),
            "no policy": ((page, "identity"), page_with(content_security_policy=None), "too weak"),
            "inline": (
                (page, "identity"),
                page_with(content_security_policy=policy + "; style-src 'unsafe-inline'"),
                "too weak",
            ),
            "commands": ((f"{web.SITE}/cli/", "identity"), (200, {}, b"#!/bin/sh"), "/cli/ answered 200, not 404"),
            "no server": ((f"{web.SITE}/healthz", "identity"), (404, {}, b""), "/healthz answered 404, not 200"),
            "plain http": (("http://monoid.link/join", "identity"), (200, {}, body), "not to https"),
        }
        for name, (asked, answer, said) in wrong.items():
            with self.subTest(name=name):
                self.refused(lambda: self.checked(bundle, {asked: answer}), said)

    def test_a_new_host_has_five_minutes_in_all(self):
        bundle = pack(self.root)
        site = Site(bundle.files)

        def later(url, encoding="identity"):
            if self.clock["now"] < 290:
                raise OSError("no certificate yet")
            return site.get(url, encoding)

        with mock.patch.object(web, "get", side_effect=later):
            web.until_right(web.site_checks(bundle.files), seconds=web.READY_SECONDS)
        self.assertEqual(self.clock["now"], 290)

        never = mock.Mock(side_effect=OSError("no certificate yet"))
        with mock.patch.object(web, "get", never):
            checks = web.site_checks(bundle.files)
            self.refused(lambda: web.until_right(checks, seconds=web.READY_SECONDS), "no certificate yet")
        self.assertEqual(self.clock["now"], 290 + 300)


if __name__ == "__main__":
    unittest.main()
