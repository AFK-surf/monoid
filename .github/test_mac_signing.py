"""mac_signing.py's notary wait (python3 -m unittest discover -s .github -p 'test_mac_signing.py'): one submission,
its id said at once, the verdict waited for until a bound at most, never submitted again."""
import contextlib
import importlib.util
import io
import json
import subprocess
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('mac_signing', Path(__file__).with_name('mac_signing.py'))
mac_signing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mac_signing)


class Notary:
    """A stand-in for `xcrun notarytool`: what each submit and wait answers, every call kept."""

    def __init__(self, submit, wait):
        self.submit, self.wait, self.calls = list(submit), list(wait), []

    def __call__(self, args, **kwargs):
        self.calls.append((args, kwargs))
        verb = args[2]
        answer = (self.submit if verb == 'submit' else self.wait).pop(0)
        if isinstance(answer, BaseException):
            raise answer
        code, out = answer
        return subprocess.CompletedProcess(args, code, stdout=json.dumps(out) if isinstance(out, dict) else out, stderr='')

    def verbs(self):
        return [a[2] for a, _ in self.calls]


def run(notary, until=None, now=1000.0):
    said = io.StringIO()
    with contextlib.redirect_stdout(said):
        try:
            verdict = mac_signing.verdict_of('/tmp/app.dmg', ['--keychain-profile', 'p'], until, run_cmd=notary, clock=lambda: now)
            return verdict, None, said.getvalue()
        except SystemExit as e:
            return None, str(e), said.getvalue()


class VerdictOf(unittest.TestCase):
    def test_accepted_within_the_bound(self):
        notary = Notary([(0, {'id': 'abc-1', 'message': 'Successfully uploaded file'})], [(0, {'id': 'abc-1', 'status': 'Accepted'})])
        verdict, ended, said = run(notary, until=1120)
        self.assertIsNone(ended)
        self.assertEqual(verdict['status'], 'Accepted')
        self.assertEqual(notary.verbs(), ['submit', 'wait'])
        self.assertNotIn('--wait', notary.calls[0][0], 'the submit returns with its id, not the verdict')
        wait_args, wait_kwargs = notary.calls[1]
        self.assertEqual(wait_args[3], 'abc-1')
        self.assertEqual(wait_args[-2:], ['--timeout', '120s'])
        self.assertEqual(wait_kwargs['timeout'], 135)
        self.assertEqual(said.splitlines(), ['notarytool: submitted abc-1 for app.dmg', 'notarytool: abc-1 Accepted after 0 s'])

    def test_the_bound_reached_ends_this_with_the_id_and_no_second_submit(self):
        # notarytool wait's own timeout: no verdict in its answer
        notary = Notary([(0, {'id': 'abc-2'})], [(1, {'id': 'abc-2', 'status': 'In Progress'})])
        verdict, ended, said = run(notary, until=1100)
        self.assertIsNone(verdict)
        self.assertIn("Apple's notary has not answered for abc-2", ended)
        self.assertIn('the Mac beta is left for the next round', ended)
        self.assertEqual(notary.verbs(), ['submit', 'wait'], 'submitted once, never again')
        self.assertIn('notarytool: submitted abc-2 for app.dmg', said)
        self.assertIn('notarytool: abc-2 In Progress after', said)
        # the process given up on past its own bound (notarytool not ending): the same
        notary = Notary([(0, {'id': 'abc-3'})], [subprocess.TimeoutExpired(['xcrun'], 115)])
        verdict, ended, said = run(notary, until=1100)
        self.assertIn("Apple's notary has not answered for abc-3", ended)
        self.assertEqual(notary.verbs(), ['submit', 'wait'])

    def test_no_time_left_waits_not_at_all(self):
        notary = Notary([(0, {'id': 'abc-4'})], [])
        verdict, ended, said = run(notary, until=1000)
        self.assertIn("has not answered for abc-4: no time left", ended)
        self.assertEqual(notary.verbs(), ['submit'])

    def test_apple_saying_no_is_a_verdict_told_apart_from_no_answer(self):
        notary = Notary([(0, {'id': 'abc-5'})], [(1, {'id': 'abc-5', 'status': 'Invalid'})])
        verdict, ended, said = run(notary, until=1100)
        self.assertIsNone(ended)
        self.assertEqual(verdict['status'], 'Invalid')
        self.assertIn('notarytool: abc-5 Invalid after 0 s', said)

    def test_unbounded_without_until(self):
        notary = Notary([(0, {'id': 'abc-6'})], [(0, {'id': 'abc-6', 'status': 'Accepted'})])
        verdict, ended, said = run(notary, until=None)
        self.assertNotIn('--timeout', notary.calls[1][0])
        self.assertIsNone(notary.calls[1][1]['timeout'])

    def test_a_submit_with_no_answer_is_tried_again_and_waited_on_once(self):
        mac_signing.SUBMIT_AGAIN_AFTER = (0, 0)
        notary = Notary([(1, 'HTTP status code: 500'), (0, {'id': 'abc-7'})], [(0, {'id': 'abc-7', 'status': 'Accepted'})])
        with contextlib.redirect_stderr(io.StringIO()):
            verdict, ended, said = run(notary, until=1100)
        self.assertEqual(verdict['status'], 'Accepted')
        self.assertEqual(notary.verbs(), ['submit', 'submit', 'wait'])


if __name__ == '__main__':
    unittest.main()
