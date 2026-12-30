import importlib.util
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

spec = importlib.util.spec_from_file_location('deploy', Path(__file__).with_name('deploy.py'))
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


class AfkOidc(unittest.TestCase):
    def test_optional_deploy_secrets(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "afk-oidc.json"
            with mock.patch.object(deploy, "AFK_OIDC", path):
                self.assertEqual(deploy.afk(), {})
                data = {"issuer": " https://id.example.test ", "client_id": " test ", "client_secret": " secret "}
                expected = {"AFK_OIDC_ISSUER": "https://id.example.test", "AFK_OIDC_CLIENT_ID": "test", "AFK_OIDC_CLIENT_SECRET": "secret"}
                path.write_text(json.dumps(data))
                self.assertEqual(deploy.afk(), expected)
                path.write_text(json.dumps({**data, "name": " Example "}))
                self.assertEqual(deploy.afk(), {**expected, "AFK_OIDC_NAME": "Example"})
                path.write_text(json.dumps({**data, "primary": True}))
                self.assertEqual(deploy.afk(), {**expected, "AFK_OIDC_PRIMARY": "1"})
                path.write_text(json.dumps({**data, "primary": False}))
                self.assertEqual(deploy.afk(), expected)
                self.assertIn("AFK_OIDC_PRIMARY", deploy.SWITCHED)
                for invalid in ["{", "[]", "{}", json.dumps({**data, "client_secret": 3}), json.dumps({**data, "name": " "}), json.dumps({**data, "primary": "true"}), json.dumps({**data, "primary": 1}), json.dumps({**data, "primary": None})]:
                    with self.subTest(invalid=invalid), self.assertRaises(SystemExit):
                        path.write_text(invalid)
                        deploy.afk()


class BillingSecrets(unittest.TestCase):
    def test_stripe_and_afk_can_delete(self):
        with tempfile.TemporaryDirectory() as root:
            stripe_path = Path(root) / "stripe-config.json"
            token_path = Path(root) / "afk-can-delete-token"
            with mock.patch.object(deploy, "STRIPE_CONFIG", stripe_path), mock.patch.object(deploy, "AFK_CAN_DELETE_TOKEN", token_path):
                self.assertEqual(deploy.stripe(), {})
                self.assertEqual(deploy.afk_can_delete(), {})
                cfg = {
                    "default_env": "test",
                    "envs": {
                        "test": {
                            "secret_key": "sk_test_123",
                            "webhook_secret": "whsec_123",
                            "prices": {
                                "pro_monthly": "price_pm",
                                "pro_yearly": "price_py",
                                "team_monthly": "price_tm",
                                "team_yearly": "price_ty",
                            },
                        }
                    },
                }
                stripe_path.write_text(json.dumps(cfg))
                self.assertEqual(json.loads(deploy.stripe()["STRIPE_CONFIG"]), cfg)
                off_cfg = {**cfg, "default_env": "off"}
                stripe_path.write_text(json.dumps(off_cfg))
                self.assertEqual(json.loads(deploy.stripe()["STRIPE_CONFIG"]), off_cfg)
                rk_cfg = {
                    "default_env": "live",
                    "envs": {
                        "live": {
                            "secret_key": "rk_live_123",
                            "webhook_secret": "whsec_live_123",
                            "api_url": "https://stripe.example.test",
                            "prices": {
                                "pro_monthly": "price_pm",
                                "pro_yearly": "price_py",
                                "team_monthly": "price_tm",
                                "team_yearly": "price_ty",
                            },
                        },
                        "test": {
                            "secret_key": "rk_test_123",
                            "webhook_secret": "whsec_test_123",
                            "prices": {
                                "pro_monthly": "price_tpm",
                                "pro_yearly": "price_tpy",
                                "team_monthly": "price_ttm",
                                "team_yearly": "price_tty",
                            },
                        },
                    },
                }
                stripe_path.write_text(json.dumps(rk_cfg))
                self.assertEqual(json.loads(deploy.stripe()["STRIPE_CONFIG"]), rk_cfg)
                valid_test_prices = cfg["envs"]["test"]["prices"]
                for invalid in [
                    "{",
                    "[]",
                    "{}",
                    json.dumps({"default_env": "live", "envs": {"test": {}}}),
                    json.dumps({
                        "default_env": "test",
                        "envs": {"test": {"secret_key": "sk_test_123", "webhook_secret": "whsec_123", "prices": {"pro_monthly": "price_m", "pro_yearly": "price_y"}}},
                    }),
                    json.dumps({
                        "default_env": "test",
                        "envs": {"test": {"secret_key": "sk_test_123", "webhook_secret": "whsec_123", "prices": {"pro_monthly": "price_same", "pro_yearly": "price_same", "team_monthly": "price_tm", "team_yearly": "price_ty"}}},
                    }),
                    json.dumps({"default_env": "test", "envs": {"test": {"secret_key": "sk_live_123", "webhook_secret": "whsec_123", "prices": valid_test_prices}}}),
                    json.dumps({"default_env": "live", "envs": {"live": {"secret_key": "sk_test_123", "webhook_secret": "whsec_123", "prices": valid_test_prices}}}),
                    json.dumps({"default_env": "live", "envs": {"live": {"secret_key": "pk_live_123", "webhook_secret": "whsec_123", "prices": valid_test_prices}}}),
                    json.dumps({"default_env": "test", "envs": {"test": {"secret_key": "sk_test_123", "webhook_secret": "   ", "prices": valid_test_prices}}}),
                    json.dumps({"default_env": "test", "envs": {"test": {"secret_key": "sk_test_123", "webhook_secret": "whsec_123", "api_url": "http://stripe.example.test", "prices": valid_test_prices}}}),
                    json.dumps({"default_env": "test", "envs": {"test": {"secret_key": "sk_test_123", "webhook_secret": "whsec_123", "api_url": "https://user:pass@stripe.example.test", "prices": valid_test_prices}}}),
                    json.dumps({"default_env": "test", "envs": {"test": {"secret_key": "sk_test_123", "webhook_secret": "whsec_123", "api_url": "https://stripe.example.test?a=1", "prices": valid_test_prices}}}),
                    json.dumps({"default_env": "test", "envs": {"test": {"secret_key": "sk_test_123", "webhook_secret": "whsec_123", "api_url": "https://stripe.example.test#frag", "prices": valid_test_prices}}}),
                ]:
                    with self.subTest(invalid=invalid), self.assertRaises(SystemExit):
                        stripe_path.write_text(invalid)
                        deploy.stripe()
                token_path.write_text("  tok-secret  \n")
                self.assertEqual(deploy.afk_can_delete(), {"AFK_CAN_DELETE_TOKEN": "tok-secret"})
                token_path.write_text("   \n")
                self.assertEqual(deploy.afk_can_delete(), {})


class RelayContainer(unittest.TestCase):
    def test_monoid_keeps_the_container_bound_to_its_relay_namespace(self):
        template = deploy.read_template(deploy.PARTS['relay'])
        stillfail = deploy.for_cloud(template, '')
        monoid = deploy.for_cloud(template, 'monoid')
        self.assertEqual(stillfail['containers'][0]['name'], 'stillfail-relay-relay')
        self.assertEqual(monoid['containers'], [{**stillfail['containers'][0], 'name': 'ember-relay-relay'}])
        self.assertEqual(monoid['name'], stillfail['name'])
        self.assertEqual(monoid['durable_objects'], stillfail['durable_objects'])


def build_dir(root: Path) -> Path:
    build = root / 'cloud-web'
    build.mkdir()
    (build / 'index.html').write_text('<!doctype html>\n')
    (build / 'build.json').write_text(json.dumps({'version': '0.1.9999', 'revision': 'abc'}) + '\n')
    return build


def response(body, status=200):
    result = io.BytesIO(body if isinstance(body, bytes) else json.dumps(body).encode())
    result.status = status
    return result


def failure(status, body=b"private-token"):
    return deploy.urllib.error.HTTPError("https://api.cloudflare.com", status, "private-token", {}, io.BytesIO(body))


class CloudflareApi(unittest.TestCase):
    account = "ab" * 16

    def setUp(self):
        self.enterContext(mock.patch.dict(os.environ, {"CLOUDFLARE_API_TOKEN": " private-token "}, clear=True))
        self.open = self.enterContext(mock.patch.object(deploy.urllib.request, "urlopen"))
        self.sleep = self.enterContext(mock.patch.object(deploy.time, "sleep"))
        self.wrangler = self.enterContext(mock.patch.object(deploy, "wrangler", side_effect=AssertionError))
        self.build = build_dir(Path(self.enterContext(tempfile.TemporaryDirectory())))

    def check_request(self, method, path, token="private-token"):
        request, = self.open.call_args.args
        self.assertEqual(request.full_url, "https://api.cloudflare.com/client/v4" + path)
        self.assertEqual(request.get_method(), method)
        self.assertEqual(request.get_header("User-agent"), "stillfail-deploy")
        self.assertEqual(request.get_header("Authorization"), "Bearer " + token)
        self.assertEqual(self.open.call_args.kwargs["timeout"], 30)
        return request

    def test_account_lookup(self):
        self.open.side_effect = [failure(500), response({"success": True, "result": [{"id": self.account}]})]
        self.assertEqual(deploy.account_id(), self.account)
        self.check_request("GET", "/accounts")
        self.sleep.assert_called_once_with(5)

    def test_account_count_and_shape(self):
        for count in (0, 2):
            self.open.return_value = response({"success": True, "result": [{}] * count})
            with self.assertRaisesRegex(SystemExit, f"expected one Cloudflare account, got {count}"):
                deploy.account_id()
        for invalid in ([], {"success": False, "result": []}, {"success": True, "result": {}}, b"invalid"):
            self.open.return_value = response(invalid)
            with self.assertRaises(ValueError):
                deploy.account_id()
        self.sleep.assert_not_called()

    def test_zone(self):
        for zones, active in (([{"status": "active"}], True), ([{"status": "pending"}], False), ([], False)):
            self.open.return_value = response({"success": True, "result": zones})
            self.assertIs(deploy.beta_ready(self.account), active)
            self.check_request("GET", f"/zones?name={deploy.beta_zone()}&account.id={self.account}")

    def test_unknown_zone_stops_deployment(self):
        self.open.side_effect = [response(b"invalid")] + [OSError("private-token")] * 3
        for _ in range(2):
            with self.assertRaisesRegex(RuntimeError, "deployment stopped") as error:
                deploy.beta_ready(self.account)
            self.assertNotIn("private-token", str(error.exception.__cause__))
        self.assertEqual(self.sleep.call_args_list, [mock.call(5), mock.call(10)])

    def test_put_retries_transient_errors(self):
        self.open.side_effect = [
            failure(500), failure(400, b'{"errors":[{"code":10500}]}'), response(b"", 204),
        ]
        deploy.say_web_build(self.build, True, self.account, {"CLOUDFLARE_API_TOKEN": "put-token"})
        request = self.check_request("PUT", f"/accounts/{self.account}/r2/buckets/stillfail-releases/objects/web-beta.json", "put-token")
        self.assertEqual(request.get_header("Content-type"), "application/json")
        self.assertEqual(request.data, (self.build / "build.json").read_bytes())
        self.assertEqual(self.sleep.call_args_list, [mock.call(5), mock.call(10)])

    def test_put_rejects_unsuccessful_envelope(self):
        self.open.return_value = response({"success": False})
        with self.assertRaises(ValueError):
            deploy.say_web_build(self.build, False, self.account)
        self.check_request("PUT", f"/accounts/{self.account}/r2/buckets/stillfail-releases/objects/web.json")
        self.sleep.assert_not_called()

    def test_forbidden_fails_once_without_credentials(self):
        for action in (deploy.account_id, lambda: deploy.say_web_build(self.build, False, self.account)):
            self.open.reset_mock()
            self.open.side_effect = failure(403)
            with self.assertRaisesRegex(ValueError, "HTTP 403") as error:
                action()
            self.assertNotIn("private-token", str(error.exception))
            self.open.assert_called_once()
            self.sleep.assert_not_called()

    def test_wrangler_fallback(self):
        self.wrangler.side_effect = None
        self.wrangler.return_value = '{"accounts":[{"id":"acct"}]}'
        with mock.patch.dict(os.environ, {"CLOUDFLARE_API_TOKEN": " "}):
            self.assertEqual(deploy.account_id(), "acct")
        self.wrangler.assert_called_once_with("whoami", "--json", capture=True)
        for account, env in ((self.account, {}), ("monoid-account", None)):
            deploy.say_web_build(self.build, False, account, env)
            self.assertEqual(self.wrangler.call_args.args[:4], ("r2", "object", "put", "stillfail-releases/web.json"))
        self.assertEqual(self.wrangler.call_count, 3)
        self.open.assert_not_called()


class WranglerCommand(unittest.TestCase):
    def test_local_executable_and_fallback(self):
        with tempfile.TemporaryDirectory() as root, mock.patch.object(deploy, "ROOT", Path(root)), \
                mock.patch.object(deploy.subprocess, "run") as run:
            binary = Path(root, "node_modules", ".bin", "wrangler")
            binary.parent.mkdir(parents=True)
            for mode in (None, 0o644, 0o755):
                if mode:
                    binary.touch()
                    binary.chmod(mode)
                deploy.wrangler("deploy")
                prefix = [str(binary)] if mode == 0o755 and os.name != "nt" else ["pnpm", "exec", "wrangler"]
                self.assertEqual(run.call_args.args[0], [*prefix, "deploy"])


class WebJsonAccount(unittest.TestCase):
    # `r2 object put` takes no --config: the account must be given by CLOUDFLARE_ACCOUNT_ID, or wrangler takes the
    # one the deploy before cached (still.fail's, when stable deploys monoid's next).
    def test_put_names_the_account_over_the_environment(self):
        with tempfile.TemporaryDirectory() as root, \
                mock.patch.dict(os.environ, {'CLOUDFLARE_ACCOUNT_ID': 'cached-other', 'KEPT': 'yes'}), \
                mock.patch.object(deploy, 'wrangler') as wrangler:
            build = build_dir(Path(root))
            deploy.say_web_build(build, beta=False, account='monoid-account')
            deploy.say_web_build(build, beta=True, account='monoid-account', env={'GIVEN': '1', 'CLOUDFLARE_ACCOUNT_ID': 'x'})
        first, second = wrangler.call_args_list
        self.assertEqual(first.args[:4], ('r2', 'object', 'put', 'stillfail-releases/web.json'))
        self.assertEqual(first.kwargs['env']['CLOUDFLARE_ACCOUNT_ID'], 'monoid-account')
        self.assertEqual(first.kwargs['env']['KEPT'], 'yes')
        self.assertEqual(second.args[3], 'stillfail-releases/web-beta.json')
        self.assertEqual(second.kwargs['env'], {'GIVEN': '1', 'CLOUDFLARE_ACCOUNT_ID': 'monoid-account'})

    def test_promote_web_uses_one_account_for_deploy_and_put(self):
        response = mock.MagicMock()
        response.__enter__.return_value.status = 200
        templates = {name: deploy.read_template(name) for name in ('wrangler.jsonc', deploy.PARTS['web'])}
        with tempfile.TemporaryDirectory() as root, \
                mock.patch.object(deploy, 'ROOT', Path(root)), \
                mock.patch.object(deploy, 'read_template', lambda name='wrangler.jsonc': json.loads(json.dumps(templates[name]))), \
                mock.patch.object(deploy, 'account_id', return_value='monoid-account') as account_id, \
                mock.patch.object(deploy, 'wrangler') as wrangler, \
                mock.patch.object(deploy.urllib.request, 'urlopen', return_value=response):
            build = build_dir(Path(root))
            deploy.promote_web(str(build))
            local = json.loads((Path(root) / 'wrangler.web.local.json').read_text())
        account_id.assert_called_once_with()
        self.assertEqual(local['account_id'], 'monoid-account')
        self.assertEqual(local['assets']['directory'], str(build.resolve()))
        deployed, put = wrangler.call_args_list
        self.assertEqual(deployed.args[0], 'deploy')
        self.assertEqual(put.args[:3], ('r2', 'object', 'put'))
        self.assertEqual(put.kwargs['env']['CLOUDFLARE_ACCOUNT_ID'], 'monoid-account')

    def test_wrangler_retries_cloudflare_auth_500_not_4xx(self):
        err500 = mock.Mock(returncode=1, stdout='', stderr='A request to the Cloudflare API (/accounts) failed.\n  Authorization server error [code: 500]\n')
        ok = mock.Mock(returncode=0, stdout='{"accounts":[{"id":"acct-1"}]}', stderr='')
        with mock.patch.object(deploy.subprocess, 'run', side_effect=[err500, ok]) as run, \
                mock.patch.object(deploy.time, 'sleep') as sleep:
            out = deploy.wrangler('whoami', '--json', capture=True)
        self.assertEqual(out, ok.stdout)
        self.assertEqual(run.call_count, 2)
        sleep.assert_called_once_with(5)

        err403 = mock.Mock(returncode=1, stdout='', stderr='Authentication error [code: 10000]\n')
        with mock.patch.object(deploy.subprocess, 'run', side_effect=[err403]) as run, \
                mock.patch.object(deploy.time, 'sleep') as sleep:
            with self.assertRaises(deploy.subprocess.CalledProcessError):
                deploy.wrangler('whoami', '--json', capture=True)
        self.assertEqual(run.call_count, 1)
        sleep.assert_not_called()



class StatusPage(unittest.TestCase):
    # monoid.build/status is still.fail's page made monoid's: its mark, its name in its words, the API it asks.
    def test_another_cloud_has_its_own_status_page(self):
        with tempfile.TemporaryDirectory() as root, mock.patch.object(deploy, 'REPO', Path(root)):
            out = deploy.status_site('monoid')
            page = (out / 'status.html').read_text()
            headers = (out / '_headers').read_text()
        self.assertEqual(out, Path(root) / 'dist' / 'cloud-status')
        self.assertIn('Strict-Transport-Security: max-age=31536000\n', headers)
        self.assertIn('X-Frame-Options: DENY\n', headers)
        self.assertIn('<a class="brand" href="/">monoid</a>', page)
        self.assertIn('https://app.monoid.build/v1/status', page)
        self.assertIn('<title>状态 · monoid</title>', page)
        self.assertIn('"Status · monoid"', page)
        self.assertIn('连不上 monoid cloud', page)
        self.assertNotIn('app.still.fail', page)
        self.assertNotRegex(page, r'(?<![\w.-])still\.fail(?![\w-])|still<i>')

    # A link to the app shown in a chat: the picture says the product's name, so monoid's is its own.
    def test_another_cloud_has_its_own_link_preview(self):
        repo = Path(deploy.__file__).resolve().parent.parent
        for cloud in ('monoid', ''):
            with tempfile.TemporaryDirectory() as root, mock.patch.object(deploy, 'REPO', Path(root)):
                site = Path(root) / 'dist' / 'cloud-web'
                site.mkdir(parents=True)
                for name in ('og-image.png', 'og-image-en.png'):
                    (site / name).write_bytes((repo / 'web' / 'public' / name).read_bytes())
                page = (repo / 'web' / 'app.html').read_text()
                (site / 'index.html').write_text(page)
                deploy.rebrand_static(cloud, ('cloud-web',))
                out = (site / 'index.html').read_text()
                cards = {name: (site / name).read_bytes() for name in ('og-image.png', 'og-image-en.png')}
            if cloud:
                self.assertEqual(cards['og-image.png'], (repo / 'website/assets/og/zh-CN.png').read_bytes())
                self.assertEqual(cards['og-image-en.png'], (repo / 'website/assets/og/en.png').read_bytes())
                self.assertIn('content="monoid · 所有设备，合为一体"', out)
                self.assertIn('https://app.monoid.build/og-image.png', out)
            else:
                self.assertEqual(out, page)
                self.assertEqual(cards['og-image.png'], (repo / 'web/public/og-image.png').read_bytes())

    def test_still_fail_deploys_its_page_as_it_is(self):
        self.assertEqual(deploy.status_site(''), Path(deploy.__file__).resolve().parent / 'status')

    def test_monoid_cloud_allows_pool_oauth_callback_origin(self):
        template = deploy.read_template('wrangler.jsonc')
        self.assertNotIn('OAUTH_EXTRA_ORIGINS', template.get('vars', {}))
        monoid_cfg = deploy.for_cloud(json.loads(json.dumps(template)), 'monoid')
        self.assertEqual(monoid_cfg['vars'].get('OAUTH_EXTRA_ORIGINS'), 'https://pool.monoid.build')

class L4esPlatformSecret(unittest.TestCase):
    def test_missing_valid_and_invalid_configs(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "l4es-platform.json"
            with mock.patch.object(deploy, "L4ES_PLATFORM", path):
                self.assertEqual(deploy.l4es_platform(), {})
                self.assertIn("L4ES_PLATFORM_JSON", deploy.SWITCHED)

                path.write_text(json.dumps({
                    "url": "https://l4es.example.test///",
                    "org_id": 42,
                    "token": "tok_platform_abc123",
                }))
                out = deploy.l4es_platform()
                self.assertEqual(json.loads(out["L4ES_PLATFORM_JSON"]), {
                    "url": "https://l4es.example.test",
                    "org_id": 42,
                    "token": "tok_platform_abc123",
                })

                path.write_text(json.dumps({
                    "url": "https://l4es.example.test:8443/",
                    "org_id": 9007199254740991,
                    "token": "tok_port_ok",
                }))
                out_port = deploy.l4es_platform()
                self.assertEqual(json.loads(out_port["L4ES_PLATFORM_JSON"]), {
                    "url": "https://l4es.example.test:8443",
                    "org_id": 9007199254740991,
                    "token": "tok_port_ok",
                })

                path.write_text(json.dumps({
                    "url": "https://l4es.example.test",
                    "org_id": 1.0,
                    "token": "tok_float_int",
                }))
                out_float = deploy.l4es_platform()
                parsed_float = json.loads(out_float["L4ES_PLATFORM_JSON"])
                self.assertIs(parsed_float["org_id"], 1)
                self.assertEqual(parsed_float, {
                    "url": "https://l4es.example.test",
                    "org_id": 1,
                    "token": "tok_float_int",
                })

                valid = {"url": "https://l4es.example.test", "org_id": 7, "token": "tok_valid"}
                invalids = [
                    "{",
                    "[]",
                    "{}",
                    json.dumps({**valid, "url": "http://l4es.example.test"}),
                    json.dumps({**valid, "url": "https://user:pass@l4es.example.test"}),
                    json.dumps({**valid, "url": "https://l4es.example.test?a=1"}),
                    json.dumps({**valid, "url": "https://l4es.example.test?"}),
                    json.dumps({**valid, "url": "https://l4es.example.test#frag"}),
                    json.dumps({**valid, "url": "https://l4es.example.test#"}),
                    json.dumps({**valid, "url": "https://l4es.example.test/prefix"}),
                    json.dumps({**valid, "url": "https://l4es.example.test/api/v1"}),
                    json.dumps({**valid, "url": "https://l4es.example.test/."}),
                    json.dumps({**valid, "url": "https://l4es.example.test/x;p=1"}),
                    json.dumps({**valid, "url": "https://l4es.example.test/ path"}),
                    json.dumps({**valid, "url": "https://l4es.example.test:abc"}),
                    json.dumps({**valid, "url": "https://l4es.example.test:0"}),
                    json.dumps({**valid, "url": "https://l4es.example.test:99999"}),
                    json.dumps({**valid, "url": "https://l4es.example.test:"}),
                    json.dumps({**valid, "url": "https://192.0.2.999"}),
                    json.dumps({**valid, "url": "https://[::1"}),
                    json.dumps({**valid, "url": ""}),
                    json.dumps({**valid, "url": 123}),
                    json.dumps({**valid, "org_id": 0}),
                    json.dumps({**valid, "org_id": -3}),
                    json.dumps({**valid, "org_id": 9007199254740992}),
                    json.dumps({**valid, "org_id": True}),
                    json.dumps({**valid, "org_id": False}),
                    json.dumps({**valid, "org_id": 1.5}),
                    json.dumps({**valid, "org_id": "7"}),
                    json.dumps({**valid, "token": ""}),
                    json.dumps({**valid, "token": "   "}),
                    json.dumps({**valid, "token": "tok with space"}),
                    json.dumps({**valid, "token": "tok\n"}),
                    json.dumps({**valid, "token": " tok"}),
                    json.dumps({**valid, "token": 42}),
                ]
                for invalid in invalids:
                    with self.subTest(invalid=invalid), self.assertRaises(SystemExit):
                        path.write_text(invalid)
                        deploy.l4es_platform()

    def test_dry_run_validates_present_platform_file_and_check_prints_status(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "l4es-platform.json"
            google = Path(root) / "google-oauth.json"
            google.write_text(json.dumps({"web": {"client_id": "id", "client_secret": "sec"}}))
            path.write_text(json.dumps({"url": "http://bad.example.test", "org_id": 1, "token": "tok"}))
            with mock.patch.object(deploy, "L4ES_PLATFORM", path):
                stdout = io.StringIO()
                with mock.patch.object(deploy.sys, "argv", ["deploy.py", "--google", str(google), "--check"]), \
                     mock.patch.object(deploy, "account_id", return_value="0" * 32), \
                     mock.patch.object(deploy, "beta_ready", return_value=False), \
                     mock.patch("sys.stdout", stdout):
                    deploy.main()
                self.assertIn("l4es-platform present", stdout.getvalue())

                with mock.patch.object(deploy.sys, "argv", ["deploy.py", "--google", str(google), "--dry-run", "--skip-build", "api"]), \
                     self.assertRaises(SystemExit):
                    deploy.main()


class ReplicaR2Secret(unittest.TestCase):
    def test_missing_valid_and_invalid_configs(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "replica-r2.json"
            with mock.patch.object(deploy, "REPLICA_R2", path):
                self.assertEqual(deploy.replica_r2(), {})
                self.assertIn("REPLICA_R2_JSON", deploy.SWITCHED)

                path.write_text(json.dumps({
                    "endpoint": "https://acct.r2.cloudflarestorage.com///",
                    "bucket": "monoid-replica-prod",
                    "access_key_id": "AKIA_TEST_KEY",
                    "secret_access_key": "SECRET_TEST_VALUE",
                }))
                out = deploy.replica_r2()
                self.assertEqual(json.loads(out["REPLICA_R2_JSON"]), {
                    "endpoint": "https://acct.r2.cloudflarestorage.com",
                    "bucket": "monoid-replica-prod",
                    "access_key_id": "AKIA_TEST_KEY",
                    "secret_access_key": "SECRET_TEST_VALUE",
                    "region": "auto",
                })

                path.write_text(json.dumps({
                    "endpoint": "https://r2.example.test:8443/",
                    "bucket": "abc",
                    "access_key_id": "key123",
                    "secret_access_key": "sec456",
                    "region": "enam",
                }))
                out_port = deploy.replica_r2()
                self.assertEqual(json.loads(out_port["REPLICA_R2_JSON"]), {
                    "endpoint": "https://r2.example.test:8443",
                    "bucket": "abc",
                    "access_key_id": "key123",
                    "secret_access_key": "sec456",
                    "region": "enam",
                })

                path.write_text(json.dumps({
                    "endpoint": "https://acct.r2.cloudflarestorage.com",
                    "bucket": "b" * 63,
                    "access_key_id": "key123",
                    "secret_access_key": "sec456",
                    "region": None,
                }))
                out_null_region = deploy.replica_r2()
                self.assertEqual(json.loads(out_null_region["REPLICA_R2_JSON"])["region"], "auto")

                for ep, expected in [
                    ("https://192.0.2.1", "https://192.0.2.1"),
                    ("https://[::1]:8443/", "https://[::1]:8443"),
                    ("https://[2001:db8::1]", "https://[2001:db8::1]"),
                ]:
                    path.write_text(json.dumps({
                        "endpoint": ep,
                        "bucket": "monoid-replica-prod",
                        "access_key_id": "key123",
                        "secret_access_key": "sec456",
                    }))
                    self.assertEqual(json.loads(deploy.replica_r2()["REPLICA_R2_JSON"])["endpoint"], expected)

                valid = {
                    "endpoint": "https://acct.r2.cloudflarestorage.com",
                    "bucket": "monoid-replica-prod",
                    "access_key_id": "key123",
                    "secret_access_key": "sec456",
                }
                invalids = [
                    "{",
                    "[]",
                    "{}",
                    json.dumps({**valid, "endpoint": "http://acct.r2.cloudflarestorage.com"}),
                    json.dumps({**valid, "endpoint": "https://user:pass@acct.r2.cloudflarestorage.com"}),
                    json.dumps({**valid, "endpoint": "https://acct.r2.cloudflarestorage.com?a=1"}),
                    json.dumps({**valid, "endpoint": "https://acct.r2.cloudflarestorage.com?"}),
                    json.dumps({**valid, "endpoint": "https://acct.r2.cloudflarestorage.com#frag"}),
                    json.dumps({**valid, "endpoint": "https://acct.r2.cloudflarestorage.com#"}),
                    json.dumps({**valid, "endpoint": "https://acct.r2.cloudflarestorage.com/prefix"}),
                    json.dumps({**valid, "endpoint": "https://acct.r2.cloudflarestorage.com/."}),
                    json.dumps({**valid, "endpoint": "https://acct.r2.cloudflarestorage.com/x;p=1"}),
                    json.dumps({**valid, "endpoint": "https://acct.r2.cloudflarestorage.com/ path"}),
                    json.dumps({**valid, "endpoint": "https://acct.r2.cloudflarestorage.com\\x"}),
                    json.dumps({**valid, "endpoint": "https://acct.r2.cloudflarestorage.com:abc"}),
                    json.dumps({**valid, "endpoint": "https://acct.r2.cloudflarestorage.com:0"}),
                    json.dumps({**valid, "endpoint": "https://acct.r2.cloudflarestorage.com:99999"}),
                    json.dumps({**valid, "endpoint": "https://acct.r2.cloudflarestorage.com:"}),
                    json.dumps({**valid, "endpoint": "https://192.0.2.999"}),
                    json.dumps({**valid, "endpoint": "https://1.2.3"}),
                    json.dumps({**valid, "endpoint": "https://01.2.3.4"}),
                    json.dumps({**valid, "endpoint": "https://[::1"}),
                    json.dumps({**valid, "endpoint": "https://[::1]tail"}),
                    json.dumps({**valid, "endpoint": "https://r2.invalid.123"}),
                    json.dumps({**valid, "endpoint": "https://r2.0x1"}),
                    json.dumps({**valid, "endpoint": "https://r2.0x"}),
                    json.dumps({**valid, "endpoint": "https://r2.0Xdeadbeef"}),
                    json.dumps({**valid, "endpoint": "https://a|b.test"}),
                    '{"endpoint":"https://acct.r2.cloudflarestorage.com","bucket":"monoid-replica-prod","access_key_id":"k","secret_access_key":"s","extra":NaN}',
                    '{"endpoint":"https://acct.r2.cloudflarestorage.com","bucket":"monoid-replica-prod","access_key_id":"k","secret_access_key":"s","extra":Infinity}',
                    '{"endpoint":"https://acct.r2.cloudflarestorage.com","bucket":"monoid-replica-prod","access_key_id":"k","secret_access_key":"s","extra":-Infinity}',
                    json.dumps({**valid, "endpoint": "https://r2.test%"}),
                    json.dumps({**valid, "endpoint": "https://a..b.test"}),
                    json.dumps({**valid, "endpoint": "https://-bad.test"}),
                    json.dumps({**valid, "endpoint": "https://bad-.test"}),
                    json.dumps({**valid, "endpoint": ""}),
                    json.dumps({**valid, "endpoint": 123}),
                    json.dumps({**valid, "bucket": "ab"}),
                    json.dumps({**valid, "bucket": "a" * 64}),
                    json.dumps({**valid, "bucket": "BadBucket"}),
                    json.dumps({**valid, "bucket": "-bad-bucket"}),
                    json.dumps({**valid, "bucket": "bad-bucket-"}),
                    json.dumps({**valid, "bucket": "bad.bucket"}),
                    json.dumps({**valid, "bucket": "bad_bucket"}),
                    json.dumps({**valid, "bucket": ""}),
                    json.dumps({**valid, "bucket": 123}),
                    json.dumps({**valid, "access_key_id": ""}),
                    json.dumps({**valid, "access_key_id": "   "}),
                    json.dumps({**valid, "access_key_id": "key with space"}),
                    json.dumps({**valid, "access_key_id": "key\n"}),
                    json.dumps({**valid, "access_key_id": "key\u0085"}),
                    json.dumps({**valid, "access_key_id": "\ufeffkey"}),
                    json.dumps({**valid, "access_key_id": "key\x7f"}),
                    json.dumps({**valid, "access_key_id": "clé"}),
                    json.dumps({**valid, "access_key_id": 42}),
                    json.dumps({**valid, "secret_access_key": ""}),
                    json.dumps({**valid, "secret_access_key": "   "}),
                    json.dumps({**valid, "secret_access_key": "sec with space"}),
                    json.dumps({**valid, "secret_access_key": "sec\t"}),
                    json.dumps({**valid, "secret_access_key": "sec\u0085"}),
                    json.dumps({**valid, "secret_access_key": "\ufeffsec"}),
                    json.dumps({**valid, "secret_access_key": 42}),
                    json.dumps({**valid, "region": ""}),
                    json.dumps({**valid, "region": "auto 1"}),
                    json.dumps({**valid, "region": "auto\u0085"}),
                    json.dumps({**valid, "region": "\ufeffauto"}),
                    json.dumps({**valid, "region": 123}),
                ]
                for invalid in invalids:
                    with self.subTest(invalid=invalid), self.assertRaises(SystemExit):
                        path.write_text(invalid)
                        deploy.replica_r2()
                for outer_ws in ("\u0085", "\u001c", "\ufeff"):
                    with self.subTest(outer_ws=repr(outer_ws)), self.assertRaises(SystemExit):
                        path.write_text(outer_ws + json.dumps(valid))
                        deploy.replica_r2()
                path.write_text(" \t\r\n" + json.dumps(valid) + " \r\n")
                self.assertIn("REPLICA_R2_JSON", deploy.replica_r2())

    def test_dry_run_validates_present_replica_r2_file_and_check_prints_status(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "replica-r2.json"
            google = Path(root) / "google-oauth.json"
            google.write_text(json.dumps({"web": {"client_id": "id", "client_secret": "sec"}}))
            path.write_text(json.dumps({
                "endpoint": "http://bad.example.test",
                "bucket": "valid-bucket",
                "access_key_id": "k",
                "secret_access_key": "s",
            }))
            with mock.patch.object(deploy, "REPLICA_R2", path):
                stdout = io.StringIO()
                with mock.patch.object(deploy.sys, "argv", ["deploy.py", "--google", str(google), "--check"]), \
                     mock.patch.object(deploy, "account_id", return_value="0" * 32), \
                     mock.patch.object(deploy, "beta_ready", return_value=False), \
                     mock.patch("sys.stdout", stdout):
                    deploy.main()
                self.assertIn("replica-r2 present", stdout.getvalue())

                with mock.patch.object(deploy.sys, "argv", ["deploy.py", "--google", str(google), "--dry-run", "--skip-build", "api"]), \
                     self.assertRaises(SystemExit):
                    deploy.main()


if __name__ == '__main__': unittest.main()
