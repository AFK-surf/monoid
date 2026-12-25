"""Release selection must stay pinned as beta advances, and fail before publishing unsafe candidates."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('stable_plan', Path(__file__).with_name('stable-plan.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class StablePlanTest(unittest.TestCase):
    def git(self, *args):
        return subprocess.check_output(['git', *args], stderr=subprocess.DEVNULL, text=True).strip()

    def commit(self, name):
        self.git('add', '.')
        self.git('commit', '-qm', name, '--allow-empty')
        return self.git('rev-parse', 'HEAD')

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.before = os.getcwd()
        os.chdir(self.tmp.name)
        self.git('init', '-q', '-b', 'main')
        self.git('config', 'user.email', 'test@example.invalid')
        self.git('config', 'user.name', 'Release test')
        self.commit('initial')
        Path('docs/releases').mkdir(parents=True)
        Path('docs/releases/0.1.2.md').write_text('---\nversion: 2\ndate: 2026-10-02\nparts: [web, station, android, desktop]\n---\n- Compatible clients\n')
        self.release = self.commit('reviewed notes')
        self.newer = self.commit('beta advances')
        self.git('update-ref', 'refs/remotes/origin/main', self.newer)
        self.conclusion = 'success'
        self.run_ids = None
        self.expired = False
        self.expired_runs = set()
        self.idle_runs = set()
        self.built_on = 'main'
        self.artifact = 'cloud-web-pion'
        self.original_output = module.output
        self.mock = patch.object(module, 'output', self.output)
        self.mock.start()

    def tearDown(self):
        self.mock.stop()
        os.chdir(self.before)
        self.tmp.cleanup()

    def output(self, *args):
        if args[0] == 'node':
            return json.dumps([{'version': int(f.name.split('.')[2])} for f in Path('docs/releases').glob('0.1.*.md')])
        if args[:3] == ('gh', 'run', 'list'):
            self.asked = (args[args.index('--branch') + 1], args[args.index('--commit') + 1])
            if self.run_ids is not None:
                return json.dumps(self.run_ids)
            return json.dumps([{'databaseId': 1, 'conclusion': self.conclusion}])
        if args[:2] == ('gh', 'api'):
            runs = self.run_ids or [{'databaseId': 1, 'conclusion': self.conclusion}]
            if '/runs/' in args[2]:
                run = next(r for r in runs if r['databaseId'] == int(args[2].split('/runs/')[1]))
                return json.dumps({'id': run['databaseId'], 'conclusion': run['conclusion'], 'head_sha': self.release,
                                   'path': '.github/workflows/pipeline.yml', 'head_branch': self.built_on,
                                   'head_repository': {'full_name': module.REPO}})
            self.assertIn(f'/actions/artifacts?name=cloud-web-pion-{self.release}&', args[2])
            return json.dumps({'artifacts': [{'name': f'{self.artifact}-{self.release}', 'workflow_run': {'id': r['databaseId']},
                                              'expired': self.expired or r['databaseId'] in self.expired_runs}
                                             for r in runs if r['databaseId'] not in self.idle_runs]})
        return self.original_output(*args)

    def test_default_remains_pinned_when_beta_advances(self):
        self.assertEqual(module.plan(), {'sha': self.release, 'version': '2', 'web': 'artifact', 'pipeline_run': '1'})
        self.assertEqual(self.asked, ('main', self.release))
        self.assertEqual(module.plan(self.release)['sha'], self.release)

    def test_unrelated_artifact_is_not_promoted(self):
        self.artifact = 'cloud-web'
        self.assertEqual(module.plan()['web'], 'build')

    def test_failed_pipeline_is_not_publishable(self):
        self.conclusion = 'failure'
        with self.assertRaisesRegex(SystemExit, 'No successful'):
            module.plan()

    def test_expired_artifact_is_built_again_from_the_release(self):
        self.expired = True
        self.assertEqual(module.plan(), {'sha': self.release, 'version': '2', 'web': 'build', 'pipeline_run': '1'})

    def test_pipeline_run_selects_matching_main_or_oldest_successful_run(self):
        self.run_ids = [
            {'databaseId': 103, 'conclusion': 'failure'},
            {'databaseId': 102, 'conclusion': 'success'},
            {'databaseId': 101, 'conclusion': 'success'},
        ]
        self.expired_runs = {102}
        self.assertEqual(module.plan(), {'sha': self.release, 'version': '2', 'web': 'artifact', 'pipeline_run': '101'})
        self.expired_runs = {102, 101}
        self.assertEqual(module.plan(), {'sha': self.release, 'version': '2', 'web': 'build', 'pipeline_run': '101'})

    def test_the_run_that_built_is_found_under_any_number_of_idle_half_hours(self):
        self.run_ids = [{'databaseId': n, 'conclusion': 'success'} for n in range(400, 300, -1)]
        self.idle_runs = set(range(301, 401))
        self.run_ids.append({'databaseId': 300, 'conclusion': 'success'})
        self.assertEqual(module.plan()['pipeline_run'], '300')
        self.assertEqual(module.plan()['web'], 'artifact')

    def test_an_artifact_of_the_queue_s_run_is_not_promoted(self):
        self.built_on = 'gh-readonly-queue/main/pr-1'
        self.assertEqual(module.plan()['web'], 'build')

    def test_pipeline_run_on_release_branch_returns_latest_successful_run(self):
        tip = self.release_branch()
        self.run_ids = [
            {'databaseId': 203, 'conclusion': 'cancelled'},
            {'databaseId': 202, 'conclusion': 'success'},
            {'databaseId': 201, 'conclusion': 'success'},
        ]
        self.assertEqual(module.plan(), {'sha': tip, 'version': '4', 'web': 'build', 'pipeline_run': '202'})

    def test_a_base_on_main_is_found_by_its_count_with_its_notes_merged_after_it(self):
        self.git('rm', '-q', 'docs/releases/0.1.2.md')
        self.commit('beta advances again')
        Path('docs/releases').mkdir(parents=True)
        Path('docs/releases/0.1.3.md').write_text('---\nversion: 3\ndate: 2026-11-10\nparts: [web]\n---\n- The day before\n')
        self.git('update-ref', 'refs/remotes/origin/main', self.commit('notes for the day before'))
        self.release = self.newer
        self.assertEqual(module.plan(), {'sha': self.newer, 'version': '3', 'web': 'artifact', 'pipeline_run': '1'})
        self.git('tag', 'deployed/stable', self.git('rev-list', '--max-parents=0', 'HEAD'))
        self.assertEqual(module.plan(self.newer)['sha'], self.newer)

    def release_branch(self, same_notes=True):
        self.git('checkout', '-q', '-b', 'release/2026-11-10', self.release)
        self.commit('a serious fix, cherry-picked')
        notes = '---\nversion: 4\ndate: 2026-11-10\nparts: [web]\nbase: 2\nbranch: release/2026-11-10\n---\n- A fix\n'
        Path('docs/releases/0.1.4.md').write_text(notes)
        tip = self.commit('notes on the branch')
        self.git('update-ref', 'refs/remotes/origin/release/2026-11-10', tip)
        self.git('checkout', '-q', 'main')
        Path('docs/releases/0.1.4.md').write_text(notes if same_notes else notes.replace('A fix', 'Another'))
        self.git('update-ref', 'refs/remotes/origin/main', self.commit('the branch\'s notes on main'))
        return tip

    def test_a_release_branch_is_its_newest_commit_built_here_its_number_a_main_commit_s_too(self):
        tip = self.release_branch()
        self.assertEqual(module.plan(), {'sha': tip, 'version': '4', 'web': 'build', 'pipeline_run': '1'})
        self.assertEqual(self.asked, ('release/2026-11-10', tip))
        self.assertEqual(module.plan(tip)['sha'], tip)
        self.git('tag', 'deployed/stable', tip)
        self.assertEqual(module.plan()['sha'], tip)

    def test_a_release_branch_carries_the_notes_main_has(self):
        self.release_branch(same_notes=False)
        with self.assertRaisesRegex(SystemExit, 'does not carry'):
            module.plan()

    def test_after_a_release_branch_the_next_base_on_main_is_not_backwards(self):
        tip = self.release_branch()
        self.git('tag', 'deployed/stable', tip)
        Path('docs/releases/0.1.5.md').write_text('---\nversion: 5\ndate: 2026-11-11\nparts: [web]\n---\n- Next day\n')
        self.git('update-ref', 'refs/remotes/origin/main', self.commit('the next notes'))
        self.release = self.git('rev-parse', 'HEAD')
        self.assertEqual(module.plan(), {'sha': self.release, 'version': '5', 'web': 'artifact', 'pipeline_run': '1'})

    def test_not_above_the_last_release_rejects(self):
        tip = self.release_branch()
        self.git('tag', 'deployed/stable', tip)
        Path('docs/releases/0.1.3.md').write_text('---\nversion: 3\ndate: 2026-11-11\nparts: [web]\n---\n- Older\n')
        self.git('update-ref', 'refs/remotes/origin/main', self.commit('notes naming an older commit'))
        with self.assertRaisesRegex(SystemExit, 'not above'):
            module.plan(self.newer)

    def test_missing_notes_for_revision_rejects(self):
        with self.assertRaises(subprocess.CalledProcessError):
            module.plan(self.newer)

    def test_branch_revision_cannot_access_production(self):
        branch = self.commit('not on main')
        with self.assertRaises(subprocess.CalledProcessError):
            module.plan(branch)

    def test_downgrade_rejects_but_retry_is_allowed(self):
        self.git('tag', 'deployed/stable', self.release)
        self.assertEqual(module.plan()['sha'], self.release)
        self.git('tag', '-f', 'deployed/stable', self.newer)
        with self.assertRaises(subprocess.CalledProcessError):
            module.plan()

    def test_deployment_takes_priority_over_the_legacy_tag(self):
        self.git('tag', 'deployed/stable', self.newer)
        with patch.dict(os.environ, DEPLOYED_STABLE_SHA=' ' + self.release + ' '):
            self.assertEqual(module.plan()['sha'], self.release)
        self.git('tag', '-f', 'deployed/stable', self.release)
        with patch.dict(os.environ, DEPLOYED_STABLE_SHA=self.newer), self.assertRaises(subprocess.CalledProcessError):
            module.plan()

    def test_deployment_must_be_a_commit(self):
        for invalid in ['--help', 'HEAD', '0' * 40, self.release.upper(), self.git('rev-parse', 'HEAD^{tree}')]:
            with self.subTest(invalid=invalid), patch.dict(os.environ, DEPLOYED_STABLE_SHA=invalid):
                with self.assertRaisesRegex(SystemExit, 'DEPLOYED_STABLE_SHA'):
                    module.plan()

    def test_untrusted_revision_is_not_a_git_option(self):
        with self.assertRaisesRegex(SystemExit, 'full commit SHA'):
            module.plan('--help')


class PromoteWebTest(unittest.TestCase):
    """scripts/promote-web.py as stable.yml runs it: main's copy, run from elsewhere over the release's checkout."""

    def run_promote(self, env):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            sha = 'a' * 40
            # (the release's checkout: its cloud/deploy.py notes what it was given)
            repo = tmp / 'checkout'
            (repo / 'cloud').mkdir(parents=True)
            (repo / 'cloud' / 'deploy.py').write_text(
                'import sys, pathlib\npathlib.Path(sys.argv[0]).with_name("deployed").write_text(" ".join(sys.argv[1:]))\n')
            # (gh: the run, its artifacts, and the download of the one asked for)
            bin_dir = tmp / 'bin'
            bin_dir.mkdir()
            (bin_dir / 'gh').write_text(f"""#!/usr/bin/env python3
import json, pathlib, sys
a = sys.argv[1:]
if a[:1] == ['api'] and '/actions/runs/' in a[1]:
    run = int(a[1].rsplit('/', 1)[1])
    print(json.dumps({{'id': run, 'conclusion': 'success', 'head_sha': '{sha}', 'path': '.github/workflows/pipeline.yml',
                       'head_branch': 'main' if run == 7 else 'gh-readonly-queue/main/pr-1',
                       'head_repository': {{'full_name': 'AFK-surf/monoid'}}}}))
elif a[:1] == ['api']:
    name = a[1].split('?name=')[1].split('&')[0]
    assert name in ['cloud-web-pion-{sha}', 'monoid-cloud-web-pion-{sha}'], name
    print(json.dumps({{'artifacts': [{{'name': name, 'expired': run == 5, 'workflow_run': {{'id': run}}}} for run in (5, 6, 7)]}}))
elif a[:2] == ['run', 'download']:
    assert a[2] == '7', a
    out = pathlib.Path(a[a.index('-D') + 1])
    (out / 'build.json').write_text(json.dumps({{'revision': '{sha}'}}))
    pathlib.Path('{tmp}/asked').write_text(a[a.index('-n') + 1])
""")
            (bin_dir / 'gh').chmod(0o755)
            script = tmp / 'elsewhere' / 'promote-web.py'
            script.parent.mkdir()
            script.write_text((Path(__file__).resolve().parents[1] / 'scripts' / 'promote-web.py').read_text())
            run_env = {**os.environ, 'PATH': f'{bin_dir}{os.pathsep}{os.environ["PATH"]}', 'STILLFAIL_REPO_ROOT': str(repo), **env}
            subprocess.run([sys.executable, str(script), '--revision', sha], env=run_env, check=True, capture_output=True)
            return (tmp / 'asked').read_text(), (repo / 'cloud' / 'deployed').read_text().split()[0]

    def test_the_pure_pion_web_and_monoid_s(self):
        sha = 'a' * 40
        self.assertEqual(self.run_promote({'STILLFAIL_CLOUD': ''}), (f'cloud-web-pion-{sha}', 'promote-web'))
        self.assertEqual(self.run_promote({'STILLFAIL_CLOUD': 'monoid'}), (f'monoid-cloud-web-pion-{sha}', 'promote-web'))


class StablePinTest(unittest.TestCase):
    """stable.yml's app-web pin step, run as it is over a release's files."""
    A = ('0123456789abcdef' * 3)[:40]
    B = ('fedcba9876543210' * 3)[:40]

    @classmethod
    def setUpClass(cls):
        text = Path(__file__).with_name('workflows').joinpath('stable.yml').read_text()
        job = text[text.index('\n  app-web:\n'):]
        at = job.index('      - id: pin\n')
        body = job[job.index('        run: |\n', at) + len('        run: |\n'):]
        lines = []
        for line in body.split('\n'):
            if line.strip() and not line.startswith('          '):
                break
            lines.append(line[10:])
        cls.script = '\n'.join(lines)

    def run_pin(self, files):
        with tempfile.TemporaryDirectory() as d:
            for name, content in files.items():
                Path(d, name).parent.mkdir(parents=True, exist_ok=True)
                Path(d, name).write_bytes(content.encode())
            out = Path(d, 'out')
            out.write_text('')
            r = subprocess.run(['bash', '-e', '-c', self.script], cwd=d, env={**os.environ, 'GITHUB_OUTPUT': str(out)}, capture_output=True, text=True)
            said = dict(l.split('=', 1) for l in out.read_text().split('\n') if '=' in l)
            return r.returncode, said

    def test_toolchain_and_its_seed(self):
        self.assertEqual(self.run_pin({'pion/app/TOOLCHAIN': self.A + '\n', 'pion/app/TOOLCHAIN_SEED': self.A + '\n'}), (0, {'pion_sha': self.A, 'use_seed': 'true'}))
        self.assertEqual(self.run_pin({'pion/app/TOOLCHAIN': self.A, 'pion/app/TOOLCHAIN_SEED': self.B}), (0, {'pion_sha': self.A, 'use_seed': 'false'}))

    def test_toolchain_without_a_good_seed_fails(self):
        for seed in (None, '', '\n', self.A + '\n\n', self.A.upper(), self.A + '\x00'):
            files = {'pion/app/TOOLCHAIN': self.A + '\n'}
            if seed is not None:
                files['pion/app/TOOLCHAIN_SEED'] = seed
            rc, said = self.run_pin(files)
            self.assertNotEqual(rc, 0, repr(seed))
            self.assertEqual(said, {}, repr(seed))

    def test_missing_toolchain_fails(self):
        rc, said = self.run_pin({'pion/app/TOOLCHAIN_SEED': self.B})
        self.assertNotEqual(rc, 0)
        self.assertEqual(said, {})


if __name__ == '__main__':
    unittest.main()
