"""Exercise the deployment CLI against a loopback GitHub stub and real Git tags."""
import contextlib
import importlib.util
import io
import json
import os
import subprocess
import tempfile
import threading
import unittest
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import call, patch

spec = importlib.util.spec_from_file_location('marker', Path(__file__).with_name('deployed-marker.py'))
marker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(marker)
SHA = 'ab' * 20
NONCE = '%032x' % 7
ROOT = '/repos/example/project/deployments'
BETA = ROOT + '?environment=deployed%2Fbeta&per_page=30&page=1'
FIND = ROOT + f'?environment=deployed%2Fbeta&sha={SHA}&per_page=10'
STATION = ROOT + '?environment=deployed%2Fbeta-station&per_page=30&page=1'
GET = ['get', 'deployed/beta-station', '--fallback-tag', 'deployed/beta-station',
       '--fallback-env', 'deployed/beta', '--fallback-tag', 'deployed/beta']


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
        self.server.requests.append((self.command, self.path, self.headers.get('Authorization'),
                                     json.loads(body) if body else None))
        code, data = self.server.responses.pop(0) if self.server.responses else (400, {})
        if self.headers.get('X-GitHub-Api-Version') != '2022-11-28':
            code = 400
        self.send_response(code)
        self.end_headers()
        self.wfile.write(json.dumps(data).encode())

    do_POST = do_GET

    def log_message(self, *args):
        pass


class MarkerTest(unittest.TestCase):
    def setUp(self):
        server = HTTPServer(('127.0.0.1', 0), Handler)
        server.requests = self.requests = []
        server.responses = self.responses = []
        thread = threading.Thread(target=server.serve_forever, args=(0.01,))
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.start(patch.object(marker, 'API', f'http://127.0.0.1:{server.server_port}'))
        self.start(patch.dict(os.environ, GITHUB_REPOSITORY='example/project', GH_TOKEN='test-primary',
                              GITHUB_TOKEN='test-secondary', NO_PROXY='127.0.0.1', no_proxy='127.0.0.1'))
        # A Git hook exports GIT_DIR and friends, which would aim repo() at the real repository.
        for name in [name for name in os.environ if name.startswith('GIT_')]:
            del os.environ[name]
        self.sleep = self.start(patch.object(marker.time, 'sleep'))
        self.start(patch.object(uuid, 'uuid4', return_value=uuid.UUID(int=7)))

    def start(self, mock):
        self.addCleanup(mock.stop)
        return mock.start()

    def repo(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(tmp.name)
        self.git('init', '-q')
        self.git('-c', 'user.name=Lin', '-c', 'user.email=lin@example.com', 'commit',
                 '--no-gpg-sign', '--allow-empty', '-qm', 'release')
        self.git('tag', 'deployed/beta')
        return self.git('rev-parse', 'HEAD')

    def git(self, *args):
        return subprocess.check_output(['git', *args], text=True).strip()

    def cli(self, *args, error=None):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = marker.main(args)
        for token in ('test-primary', 'test-secondary'):
            self.assertNotIn(token, out.getvalue() + err.getvalue())
        self.assertEqual(code, 1 if error else 0, err.getvalue())
        if error:
            self.assertIn(error, err.getvalue())
            self.assertEqual(out.getvalue(), '')
        self.assertEqual(self.responses, [])
        return out.getvalue().strip()

    def test_publish(self):
        self.responses.extend([(201, {'id': 42}), (201, {'state': 'success'})])
        self.cli('set', 'deployed/beta', SHA)
        self.assertEqual(self.requests, [
            ('POST', ROOT, 'Bearer test-primary', {
                'ref': SHA, 'environment': 'deployed/beta', 'task': 'deploy', 'auto_merge': False,
                'required_contexts': [], 'transient_environment': False, 'production_environment': False,
                'description': 'Record deployed/beta', 'payload': {'nonce': NONCE}}),
            ('POST', ROOT + '/42/statuses', 'Bearer test-primary',
             {'state': 'success', 'description': 'Published deployed/beta'})])

    def test_invalid_sha_never_sent(self):
        for invalid in (SHA.upper(), SHA[:-1], SHA + '\n', 'g' * 40):
            self.cli('set', 'deployed/beta', invalid, error='SHA')
        self.assertEqual(self.requests, [])

    def test_retry_status_without_creating_another_deployment(self):
        self.responses.extend([(201, {'id': 1}), (502, {}), (200, []), (503, {}),
                               (200, [{'state': 'pending'}]), (201, {'state': 'success'})])
        self.cli('set', 'deployed/beta', SHA)
        self.assertEqual([r[1] for r in self.requests], [ROOT] + [ROOT + '/1/statuses',
                         ROOT + '/1/statuses?per_page=1'] * 2 + [ROOT + '/1/statuses'])
        self.assertEqual(self.sleep.call_args_list, [call(5), call(10)])

    def posts(self):
        return [r[1] for r in self.requests if r[0] == 'POST']

    def test_create_landed_despite_500_is_reused(self):
        self.responses.extend([(500, {}), (200, [{'id': 7, 'payload': {'nonce': NONCE}}]),
                               (201, {'state': 'success'})])
        self.cli('set', 'deployed/beta', SHA)
        self.assertEqual([r[1] for r in self.requests], [ROOT, FIND, ROOT + '/7/statuses'])
        self.assertEqual(self.sleep.call_args_list, [call(5)])

    def test_create_never_reuses_other_deployments_of_the_sha(self):
        self.responses.extend([
            (500, {}), (200, [{'id': 3, 'payload': {}}, {'id': 4, 'payload': {'nonce': 'other'}},
                              {'id': 5, 'payload': 'nonce'}, 'junk']),
            (201, {'id': 8}), (201, {'state': 'success'})])
        self.cli('set', 'deployed/beta', SHA)
        self.assertEqual([r[1] for r in self.requests], [ROOT, FIND, ROOT, ROOT + '/8/statuses'])
        self.assertEqual(self.requests[0][3], self.requests[2][3])

    def test_last_create_landed_despite_500_is_reused(self):
        self.responses.extend([(500, {}), (200, []), (502, {}), (200, []), (503, {}),
                               (200, [{'id': 9, 'payload': {'nonce': NONCE}}]),
                               (201, {'state': 'success'})])
        self.cli('set', 'deployed/beta', SHA)
        self.assertEqual(self.posts(), [ROOT] * 3 + [ROOT + '/9/statuses'])
        self.assertEqual(self.sleep.call_args_list, [call(5), call(10), call(15)])

    def test_status_landed_despite_500_is_reused(self):
        self.responses.extend([(201, {'id': 42}), (500, {}), (200, [{'state': 'success'}])])
        self.cli('set', 'deployed/beta', SHA)
        self.assertEqual([r[1] for r in self.requests],
                         [ROOT, ROOT + '/42/statuses', ROOT + '/42/statuses?per_page=1'])

    def test_create_unconfirmed_fails_closed(self):
        self.responses.extend([(500, {}), (200, []), (500, {}), (502, {}),
                               (500, {}), (200, [{'id': 3, 'payload': {'nonce': 'other'}}])])
        self.cli('set', 'deployed/beta', SHA, error='POST deployments failed (HTTP 500)')
        self.assertEqual(self.posts(), [ROOT] * 3)
        self.assertEqual(self.sleep.call_args_list, [call(5), call(10), call(15)])

    def test_status_unconfirmed_fails_closed(self):
        self.responses.extend([(201, {'id': 1})] + [(500, {}), (200, [{'state': 'failure'}])] * 3)
        self.cli('set', 'deployed/beta', SHA, error='POST deployments/1/statuses failed (HTTP 500)')

    def test_create_client_error_neither_retries_nor_reads(self):
        self.responses.append((422, {'message': 'test-primary'}))
        self.cli('set', 'deployed/beta', SHA, error='POST deployments failed (HTTP 422)')
        self.assertEqual([r[1] for r in self.requests], [ROOT])
        self.sleep.assert_not_called()

    def test_latest_valid_success(self):
        os.environ.pop('GH_TOKEN')
        self.responses.extend([(502, {}), (200, [{'id': i, 'sha': 'bad' if i == 4 else SHA}
                                                for i in range(1, 7)])])
        self.responses.extend((200, [{'state': s}] if s else [])
                              for s in ('pending', 'failure', None, 'success', 'success'))
        self.assertEqual(self.cli(*GET), SHA)
        paths = [STATION, STATION] + [ROOT + f'/{i}/statuses?per_page=1' for i in range(1, 6)]
        self.assertEqual(self.requests, [('GET', p, 'Bearer test-secondary', None) for p in paths])
        self.sleep.assert_called_once_with(5)

    def test_non_empty_without_success_fails_closed(self):
        self.repo()
        self.git('tag', 'deployed/beta-station')
        self.responses.append((200, [{'id': i, 'sha': SHA.upper() if i == 4 else SHA}
                                     for i in range(1, 5)]))
        self.responses.extend((200, [{'state': state}] if state else [])
                              for state in ('pending', 'failure', None, 'success'))
        self.cli(*GET, error='No successful deployment found for deployed/beta-station')

    def page(self, first, last_state):
        self.responses.extend([
            (200, [{'id': first, 'sha': SHA}, {'id': first + 1, 'sha': SHA}]),
            (200, [{'state': 'pending'}]), (200, [{'state': last_state}])])

    def assert_two_pages(self):
        self.assertEqual([path for _, path, _, _ in self.requests if path.startswith(ROOT + '?')],
                         [ROOT + f'?environment=deployed%2Fbeta-station&per_page=2&page={i}'
                          for i in (1, 2)])

    @patch.object(marker, 'PAGE_SIZE', 2)
    @patch.object(marker, 'MAX_PAGES', 3)
    def test_latest_paginates_to_find_success(self):
        self.page(1, 'failure')
        self.page(3, 'success')
        self.assertEqual(self.cli(*GET), SHA)
        self.assert_two_pages()

    @patch.object(marker, 'PAGE_SIZE', 2)
    @patch.object(marker, 'MAX_PAGES', 2)
    def test_latest_page_limit_fails_closed(self):
        self.page(1, 'failure')
        self.page(3, 'failure')
        self.cli(*GET, error='No successful deployment found for deployed/beta-station')
        self.assert_two_pages()

    def test_statusless_only_deployments_fall_back(self):
        commit = self.repo()
        self.git('tag', 'deployed/beta-station')
        self.responses.extend([(200, [{'id': 1, 'sha': SHA}, {'id': 2, 'sha': SHA}]),
                               (200, []), (200, [])])
        self.assertEqual(self.cli(*GET), commit)

    @patch.object(marker, 'PAGE_SIZE', 2)
    @patch.object(marker, 'MAX_PAGES', 3)
    def test_full_page_followed_by_empty_page_fails_closed(self):
        self.page(1, 'failure')
        self.responses.append((200, []))
        self.cli(*GET, error='No successful deployment found for deployed/beta-station')
        self.assert_two_pages()

    @patch.object(marker, 'PAGE_SIZE', 2)
    @patch.object(marker, 'MAX_PAGES', 2)
    def test_page_limit_statusless_still_fails_closed(self):
        self.repo()
        self.git('tag', 'deployed/beta-station')
        for first in (1, 3):
            self.responses.extend([(200, [{'id': first, 'sha': SHA}, {'id': first + 1, 'sha': SHA}]),
                                   (200, []), (200, [])])
        self.cli(*GET, error='No successful deployment found for deployed/beta-station')
        self.assert_two_pages()

    def test_fallback_order(self):
        commit = self.repo()
        self.git('tag', 'deployed/beta-station')
        self.responses.append((200, []))
        self.assertEqual(self.cli(*GET), commit)
        self.git('tag', '-d', 'deployed/beta-station')
        self.responses.extend([(200, []), (200, [{'id': 5, 'sha': SHA}]), (200, [{'state': 'success'}])])
        self.assertEqual(self.cli(*GET), SHA)
        self.responses.extend([(200, []), (200, [])])
        self.assertEqual(self.cli(*GET), commit)
        self.git('tag', '-d', 'deployed/beta')
        self.responses.extend([(200, []), (200, [])])
        self.assertEqual(self.cli(*GET), '')
        self.assertEqual([r[1] for r in self.requests], [
            STATION, STATION, BETA, ROOT + '/5/statuses?per_page=1', STATION, BETA, STATION, BETA])

    def test_errors_never_fall_back_to_tags(self):
        self.repo()
        self.git('tag', 'deployed/beta-station')
        for code in (401, 403, 503):
            for status in (False, True):
                with self.subTest(code=code, status=status):
                    self.sleep.reset_mock()
                    if status:
                        self.responses.append((200, [{'id': 1, 'sha': SHA}]))
                    self.responses.extend([(code, {'message': 'test-primary'})] * (3 if code == 503 else 1))
                    self.cli(*GET, error=f'HTTP {code}')
                    self.assertEqual(self.sleep.call_args_list, [call(5), call(10)] if code == 503 else [])
        self.responses.append((200, {}))
        self.cli(*GET, error='Invalid GitHub deployment list')

    def test_network_failure(self):
        with patch.object(marker.urllib.request, 'urlopen', side_effect=TimeoutError('test-primary')):
            self.cli(*GET, error='TimeoutError')
        self.assertEqual(self.sleep.call_args_list, [call(5), call(10)])


if __name__ == '__main__':
    unittest.main()
