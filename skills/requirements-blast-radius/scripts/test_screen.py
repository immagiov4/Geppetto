"""Behavior checks for the public source boundary, ranking, and cache."""
import importlib.util
import json
import os
from pathlib import Path
from contextlib import redirect_stderr
from io import StringIO
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('screen', Path(__file__).with_name('screen.py'))
screen = importlib.util.module_from_spec(spec)
spec.loader.exec_module(screen)

class ScreenChecks(unittest.TestCase):
    def test_revision_timeout_is_an_explicit_context_error_without_a_receipt(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            screen.git(root, 'init', '-q')
            output = root/'result.json'
            args = ['--repo', folder, '--request-file', str(root/'request.txt'),
                    '--cache', str(root/'cache'), '--output', str(output), '--timeout-seconds', '0.5',
                    '--session', 'fixture', '--turn', 'active']
            with patch.object(screen, 'git', side_effect=subprocess.TimeoutExpired('git rev-parse', 5)):
                self.assertEqual(screen.main(args), 1)
            self.assertFalse(output.exists())
            self.assertFalse((root/'.geppetto/hook-events.jsonl').exists())

    def test_timeout_terminates_git_descendants_and_writes_to_the_pre_resolved_log(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            screen.git(root, 'init', '-q')
            (root/'save.py').write_text('save = True\n', encoding='utf-8')
            screen.git(root, 'add', 'save.py')
            screen.git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture')
            revision = screen.git(root, 'rev-parse', 'HEAD').strip()
            (root/'.geppetto').mkdir()
            (root/'.geppetto/config.json').write_text('{"screen":{"shareSource":true}}', encoding='utf-8')
            (root/'request.txt').write_text('Save', encoding='utf-8')
            (root/'sitecustomize.py').write_text(
                'import os, pathlib, subprocess, sys, time\n'
                'run = subprocess.run\n'
                'root = pathlib.Path(os.environ["SCREEN_TEST_ROOT"])\n'
                'def delayed(args, *rest, **kwargs):\n'
                '    if isinstance(args, list) and args[0] == "git":\n'
                '        if "cat-file" in args:\n'
                '            return run([sys.executable, "-c", '
                '"import time, pathlib; pathlib.Path(\\\"started\\\").touch(); time.sleep(4); pathlib.Path(\\\"escaped\\\").touch()", '
                '], cwd=root, **kwargs)\n'
                '        if "--git-common-dir" in args and (root/"started").exists():\n'
                '            (root/"late-lookup").touch()\n'
                '            time.sleep(4)\n'
                '    return run(args, *rest, **kwargs)\n'
                'subprocess.run = delayed\n', encoding='utf-8')
            output = root/'result.json'
            args = [sys.executable, '-B', str(Path(screen.__file__).resolve()), '--repo', folder,
                    '--request-file', str(root/'request.txt'), '--cache', str(root/'cache'), '--output', str(output),
                    '--timeout-seconds', '2', '--session', 'fixture', '--turn', 'active']
            env = {**os.environ, 'PYTHONPATH': folder, 'SCREEN_TEST_ROOT': folder}
            env.pop('OPENROUTER_API_KEY', None)
            started = time.perf_counter()
            result = subprocess.run(args, cwd=root, capture_output=True, text=True, timeout=15,
                                    env=env,
                                    creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            elapsed = time.perf_counter() - started
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue((root/'started').exists(), result.stdout)
            receipt = json.loads(output.read_text(encoding='utf-8'))
            event = json.loads((root/'.git/geppetto/hook-events.jsonl').read_text(encoding='utf-8'))
            self.assertEqual((event['status'], event['revision'], event['runId'], event['sessionId'], event['turnId']),
                             ('timed-out', revision, receipt['screenRun'], 'fixture', 'active'))
            time.sleep(max(0, 5 - elapsed))
            self.assertEqual([(root/name).exists() for name in ['escaped', 'late-lookup']], [False, False])

    def test_latest_decider_uses_filtered_catalog_and_daily_cache(self):
        catalog = [
            {'id':'perplexity/pplx-decider-v1.1','created':1,'pricing':{'prompt':'0.1'}},
            {'id':'perplexity/pplx-decider-v1.2','created':2,'pricing':{'prompt':'0.1'}},
            {'id':'perplexity/pplx-decider-v1.2:free','created':2},
            {'id':'perplexity/pplx-decider-v1.3:free','created':2},
            {'id':'perplexity/pplx-decider-v1.3-20261112','created':2,'pricing':{'prompt':'0'}},
            {'id':'perplexity/pplx-decider-flash-v2.0','created':3},
        ]
        catalog += [
            {'id':'liquid/d2.0-ultra:free','pricing':{'prompt':'0.1'}},
            {'id':'liquid/d2.0-ultra','pricing':{'prompt':'0'}},
            {'id':'liquid/~d2-ultra-latest','pricing':{'prompt':'0.1'}},
            {'id':'liquid/d2.0','pricing':{'prompt':'0.1'}},
        ]
        d12 = {'id':'liquid/d1.2-ultra','created':3,'pricing':{'prompt':'0.1'}}
        d13 = {'id':'liquid/d1.3-ultra','created':2,'pricing':{'prompt':'0.1'}}
        cases = [([d12, d13], d13['id'], None), ([d12], d12['id'], None),
                 ([], 'perplexity/pplx-decider-v1.2', 'No paid Liquid Ultra model was listed by OpenRouter.')]
        for ultras, expected_model, expected_reason in cases:
            with self.subTest(model=expected_model), tempfile.TemporaryDirectory() as folder, \
                 patch.object(screen, 'decisions_catalog', return_value=catalog + ultras) as listing:
                home = Path(folder)
                cache = home/'.geppetto/latest-decider.json'
                legacy = {'day': int(time.time() / screen.UTC_DAY_SECONDS),
                          'model': 'perplexity/pplx-decider-v1.2', 'paid': True}
                screen.save_json(cache, legacy)
                self.assertEqual(screen.latest_decider(home), (expected_model, expected_reason))
                self.assertEqual(screen.latest_decider(home), (expected_model, expected_reason))
                self.assertEqual(listing.call_count, 1)
                self.assertEqual(json.loads(cache.read_text(encoding='utf-8')), legacy)

    def test_selected_model_is_checkpointed_before_chunk_cache_lookup(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as folder:
            checkpoint = Path(folder)
            args = SimpleNamespace(mode='decisions', model='perplexity/pplx-decider-v1.2',
                                   workers=1, checkpoint=folder)
            inventory = {'model_fallback_reason': screen.LIQUID_ULTRA_UNAVAILABLE}
            with patch.object(screen, 'cache_key', side_effect=TimeoutError):
                with self.assertRaises(TimeoutError):
                    screen.screen_provider(args, 'Save files', [{}], checkpoint, [], [], time.perf_counter(), inventory)
            progress = screen.read_checkpoint(checkpoint)
            self.assertEqual(progress['model'], args.model)
            self.assertEqual(progress['model_fallback_reason'], screen.LIQUID_ULTRA_UNAVAILABLE)

    def test_screen_budget_covers_the_repository_at_observed_provider_throughput(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            screen.git(root, 'init', '-q')
            (root/'src.py').write_text('abcdefghij', encoding='utf-8')
            screen.git(root, 'add', 'src.py')
            screen.git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
                       'commit', '-qm', 'fixture')
            request = root/'request.txt'
            request.write_text('Save files', encoding='utf-8')
            output = root/'screen.json'
            elapsed = 0
            pending = {}

            def submit(function, *args):
                future = screen.concurrent.futures.Future()
                pending[future] = (function, args)
                return future

            def as_completed(futures):
                for future in futures:
                    function, args = pending[future]
                    future.set_result(function(*args))
                    yield future

            def provider(*args, **kwargs):
                nonlocal elapsed
                elapsed += 40 if elapsed == 0 else 80
                return {'model': 'fixture', 'usage': {'cost': .01}, 'answers': {
                    'relevant': {'type': 'noul', 'noul': .8},
                    'reason': {'type': 'choice', 'choice': 'capability'}}}

            with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'synthetic'}), \
                 patch.object(screen, 'share_source', return_value=(True, 'project')), \
                 patch.object(screen, 'api', side_effect=provider), \
                 patch.object(screen.time, 'perf_counter', side_effect=lambda: elapsed), \
                 patch.object(screen.concurrent.futures, 'as_completed', side_effect=as_completed), \
                 patch.object(screen.concurrent.futures, 'ThreadPoolExecutor') as executor:
                executor.return_value.__enter__.return_value.submit.side_effect = submit
                code = screen.main(['--repo', folder, '--request-file', str(request), '--output', str(output),
                                    '--cache', str(root/'cache'), '--workers', '1', '--model', 'fixture',
                                    '--chunk-chars', '2'], supervise=False)

            result = json.loads(output.read_text(encoding='utf-8'))
            self.assertEqual(code, 0)
            self.assertEqual((result['completed_chunks'], result['chunk_count']), (5, 5))
            self.assertAlmostEqual(result['charged_usd'], .05)
            self.assertEqual(result.get('calibration_chunks_per_second'), 1 / 40)
            self.assertEqual(result['observed_chunks_per_second'], 5 / 360)
            self.assertEqual(result['wall_seconds'], 360)
            self.assertEqual(result['budget_seconds'], 432)

    def test_supervisor_waits_for_calibrated_budget_but_honors_an_explicit_cap(self):
        from types import SimpleNamespace
        for explicit_limit in (None, 120):
            with self.subTest(explicit_limit=explicit_limit), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                result = root/'result.json'
                args = SimpleNamespace(repo=folder, turn='active', mode='decisions',
                                       timeout_seconds=explicit_limit, output=str(result),
                                       _revision='a'*40, _receipt_log=root/'receipts.jsonl')
                elapsed = 0

                def child(command, **kwargs):
                    checkpoint = Path(command[command.index('--checkpoint') + 1])

                    def wait(timeout):
                        nonlocal elapsed
                        elapsed += timeout
                        if elapsed == 1:
                            screen.publish_checkpoint(checkpoint, {
                                'budget_seconds': 186, 'calibration_chunks_per_second': .05,
                                'completed_chunks': 1, 'chunk_count': 7,
                            })
                        if elapsed >= 180:
                            screen.save_json(result, {'complete': True, 'budget_seconds': 186})
                            screen.publish_checkpoint(checkpoint, {
                                'finished': True, 'stage': 'decisions', 'status': 'completed',
                            })
                            return 0
                        raise subprocess.TimeoutExpired(command, timeout)

                    return SimpleNamespace(wait=wait, poll=lambda: 0 if elapsed >= 180 else None)

                with patch.object(screen, 'prepare_receipt'), patch.object(screen, 'stop_worker') as stop, \
                     patch.object(screen.subprocess, 'Popen', side_effect=child), \
                     patch.object(screen.time, 'perf_counter', side_effect=lambda: elapsed):
                    progress = StringIO()
                    with redirect_stderr(progress):
                        self.assertEqual(screen.supervised_screen(args, []), 0)
                    self.assertGreaterEqual(progress.getvalue().count('1/7'), 2)
                output = json.loads(result.read_text(encoding='utf-8'))
                self.assertEqual(stop.called, explicit_limit is not None)
                self.assertEqual(output['complete'], explicit_limit is None)
                self.assertEqual(output['budget_seconds'], explicit_limit or 186)

    def test_free_admission_keeps_spacing_when_a_cooldown_ends(self):
        elapsed = 0

        def wait(timeout):
            nonlocal elapsed
            elapsed += timeout

        admission = screen.ProviderAdmission(4, request_interval=3)
        with patch.object(screen.time, 'perf_counter', side_effect=lambda: elapsed), \
             patch.object(admission.condition, 'wait', side_effect=wait):
            first = admission.enter()
            admission.leave(first, retry_after=10)
            second = admission.enter()
            admission.leave(second)
            third = admission.enter()
            admission.leave(third)
        self.assertEqual((first, second, third), (0, 10, 13))

    def test_screen_consent_precedence_and_anonymous_public_default(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)/'project'
            home = Path(folder)/'home'
            for path in [root, home]:
                (path/'.geppetto').mkdir(parents=True)
            choice = root/'.geppetto/config.json'
            user = home/'.geppetto/config.json'
            with patch.object(screen, 'public_remote', create=True, return_value=True) as lookup:
                self.assertEqual(screen.share_source(root, home), (True, 'public'))
                user.write_text('{"screen":{"shareSource":true}}')
                self.assertEqual(screen.share_source(root, home), (True, 'user'))
                choice.write_text('{"screen":{"shareSource":false}}')
                self.assertEqual(screen.share_source(root, home), (False, 'project'))
                self.assertEqual(lookup.call_count, 1)

    def test_source_choice_controls_remote_less_repository(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            screen.git(root, 'init', '-q')
            (root/'save.py').write_text('save = True')
            screen.git(root, 'add', '.')
            screen.git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
            (root/'request.txt').write_text('save')
            args = SimpleNamespace(repo=str(root), ref='HEAD', request_file=str(root/'request.txt'), output=str(root/'out.json'), cache=str(root/'cache'), chunk_chars=24000, source_suffix=[], inventory_only=False, mode='chat', model='fixture', workers=1, retries=0)
            for choice in [None, False, True]:
                (root/'.geppetto').mkdir(exist_ok=True)
                (root/'.geppetto/config.json').write_text(json.dumps({} if choice is None else {'screen': {'shareSource': choice}}))
                response = {'model': 'fixture', 'choices': [{'message': {'content': '{"score": 1, "reason": "save"}'}}], 'usage': {'cost': 0}}
                with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'fixture'}), patch.object(screen.Path, 'home', return_value=root/'isolated-home'), patch.object(screen, 'api', return_value=response) as api:
                    self.assertEqual(screen.run(args), 0)
                    result = json.loads((root/'out.json').read_text())
                    self.assertEqual(api.called, choice is True)
                    if choice is not True:
                        self.assertIn('screen.shareSource', result['reason'])
                        self.assertIn('--share-source yes', result['reason'])
                    else:
                        self.assertTrue(result['complete'])

    def test_registered_worktree_location_does_not_exclude_its_public_source_repository(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            source = base/'source'
            source.mkdir()
            screen.git(source, 'init', '-q')
            (source/'screened.py').write_text('screened = True\n')
            screen.git(source, 'add', '.')
            screen.git(source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
            worktree = base/'DevData'/'worktree'
            worktree.parent.mkdir()
            screen.git(source, 'worktree', 'add', '--detach', str(worktree), 'HEAD')
            request = base/'request.txt'
            request.write_text('Screen the committed source')
            args = SimpleNamespace(repo=str(worktree), mode='decisions', inventory_only=True, ref='HEAD',
                request_file=str(request), cache=str(base/'cache'), output=str(base/'result.json'), chunk_chars=24000,
                source_suffix=[])
            self.assertEqual(screen.run(args), 0)
            self.assertEqual(json.loads((base/'result.manifest.json').read_text())['files'][0]['path'], 'screened.py')

    def test_choice_command_preserves_other_configuration(self):
        import subprocess
        import sys
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)/'.geppetto/config.json'
            path.parent.mkdir()
            path.write_text('{"memory":{"choice":"none"}}')
            for choice in ['yes', 'no']:
                result = subprocess.run([sys.executable, str(Path(screen.__file__)), '--repo', folder, '--share-source', choice], capture_output=True, text=True, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
                self.assertEqual(result.returncode, 0, result.stderr)
                config = json.loads(path.read_text())
                self.assertEqual(config['memory']['choice'], 'none')
                self.assertEqual(config['screen']['shareSource'], choice == 'yes')


    def test_decision_result_without_usage_cost_keeps_score_model_and_reports_unknown_billing(self):
        response = {'model': 'perplexity/pplx-decider-v1.3:free', 'usage': None, 'answers': {
            'relevant': {'type': 'noul', 'noul': .8},
            'reason': {'type': 'choice', 'choice': 'capability'}}}
        chunk = {'path': 'save.ts', 'line': 1, 'offset': 0, 'source': 'save()'}
        with tempfile.TemporaryDirectory() as folder, patch.object(screen, 'api', return_value=response):
            result = screen.score_chunk('decisions', response['model'], 'Save files', chunk, Path(folder))
            self.assertEqual(result['score'], .8)
            self.assertEqual(result['model'], response['model'])
            self.assertIsNone(result['charged_usd'])

    def test_free_model_reserves_provider_admission_before_transport(self):
        from io import BytesIO
        with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'fixture'}), \
             patch.object(screen, 'reserve_free_request') as reserve, \
             patch.object(screen.urllib.request, 'urlopen', side_effect=[BytesIO(b'{}'), BytesIO(b'{}')]):
            screen.api('/fixture', {'model': 'model:free'}, retries=0)
            screen.api('/fixture', {'model': 'model:paid'}, retries=0)
            self.assertEqual(reserve.call_count, 1)

    def test_503_is_retried_but_other_http_errors_are_terminal(self):
        from io import BytesIO
        response = BytesIO(b'{"model":"fixture"}')
        unavailable = urllib.error.HTTPError('https://example.invalid', 503, 'unavailable', {}, None)
        with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'synthetic'}), patch.object(screen.urllib.request, 'urlopen', side_effect=[unavailable, response]) as transport, patch.object(screen.time, 'sleep'):
            self.assertEqual(screen.api('/fixture', {}, retries=1)['model'], 'fixture')
            self.assertEqual(transport.call_count, 2)
        for status in [401, 503]:
            error = urllib.error.HTTPError('https://example.invalid', status, 'failure', {}, None)
            with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'synthetic'}), patch.object(screen.urllib.request, 'urlopen', side_effect=error) as transport, patch.object(screen.time, 'sleep'):
                with self.assertRaisesRegex(RuntimeError, f'HTTP {status}'):
                    screen.api('/fixture', {}, retries=1)
                self.assertEqual(transport.call_count, 2 if status == 503 else 1)

    def test_rate_limit_honors_retry_after_and_reports_http_time_separately(self):
        from io import BytesIO
        elapsed = 0

        def transport(request, **kwargs):
            nonlocal elapsed
            elapsed += 1
            if elapsed == 1:
                raise urllib.error.HTTPError(request.full_url, 429, 'limited', {'Retry-After': '7'}, None)
            self.assertEqual(elapsed, 9)
            return BytesIO(b'{"id":"gen-synthetic","usage":{"cost":0.01}}')

        def sleep(seconds):
            nonlocal elapsed
            elapsed += seconds

        with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'synthetic'}), \
             patch.object(screen.urllib.request, 'urlopen', side_effect=transport), \
             patch.object(screen.time, 'sleep', side_effect=sleep), \
             patch.object(screen.time, 'perf_counter', side_effect=lambda: elapsed):
            response = screen.api('/fixture', {}, retries=1)
        self.assertEqual(response['rate_limits'], 1)
        self.assertEqual(response['queue_seconds'], 7)
        self.assertEqual(response['provider_request_seconds'], 2)
        self.assertNotIn('model_seconds', response)

    def test_retried_503_cost_gaps_survive_a_later_transport_failure(self):
        unavailable = urllib.error.HTTPError('https://example.invalid', 503, 'unavailable', {}, None)
        with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'synthetic'}), patch.object(screen.urllib.request, 'urlopen', side_effect=[unavailable, urllib.error.URLError('synthetic')]), patch.object(screen.time, 'sleep'):
            with self.assertRaises(urllib.error.URLError) as raised:
                screen.api('/fixture', {}, retries=1)
            self.assertEqual(raised.exception.retry503s, 1)

    def test_inventory_covers_committed_source_only_and_every_character(self):
        with tempfile.TemporaryDirectory() as folder:
            repo = Path(folder)
            def git(*args):
                return screen.git(repo, *args)
            git('init', '-q')
            for name, body in {'src/save.ts': 'abcd\nefgh\nij', 'tests/save.ts': 'test', 'src/save.test.ts': 'test', '.env.local': 'PRIVATE', 'src/ignored.ts': 'old'}.items():
                target = repo / name
                target.parent.mkdir(exist_ok=True)
                target.write_bytes(body.encode('utf-8'))
            git('add', 'src/save.ts', 'tests/save.ts', 'src/save.test.ts')
            git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture')
            (repo/'src/save.ts').write_text('PRIVATE DIRTY CONTENT')
            files, chunks = screen.inventory(repo, 'HEAD', 4)
            self.assertEqual([item['path'] for item in files], ['src/save.ts'])
            self.assertEqual(''.join(chunk['source'] for chunk in chunks), 'abcd\nefgh\nij')
            self.assertEqual([chunk['line'] for chunk in chunks], [1, 1, 2])

    def test_production_source_inside_distribution_or_vendor_is_included(self):
        self.assertTrue(screen.is_source('vendor/parser.py'))
        self.assertTrue(screen.is_source('dist/server.js'))

    def test_cache_reuses_identical_request_and_invalidates_changed_source_or_request(self):
        response = {'model': 'test-version', 'answers': {'relevant': {'type': 'noul', 'noul': .8}, 'reason': {'type': 'choice', 'choice': 'lifecycle'}}, 'usage': {'cost': .01}}
        chunk = {'path': 'save.ts', 'line': 1, 'offset': 0, 'source': 'save()'}
        with tempfile.TemporaryDirectory() as folder, patch.object(screen, 'api', return_value=response) as api:
            first = screen.score_chunk('decisions', 'test-model', 'upload', chunk, Path(folder))
            second = screen.score_chunk('decisions', 'test-model', 'upload', chunk, Path(folder))
            third = screen.score_chunk('decisions', 'test-model', 'speech', chunk, Path(folder))
            fourth = screen.score_chunk('decisions', 'test-model', 'upload', {**chunk, 'source': 'saveSlow()'}, Path(folder))
            self.assertEqual(api.call_count, 3)
            self.assertEqual([row['charged_usd'] for row in [first, second, third, fourth]], [.01, 0, .01, .01])

    def test_reported_spend_survives_invalid_scoring_response(self):
        response = {'model': 'test', 'choices': [{'message': {'content': 'invalid JSON'}}], 'usage': {'cost': .02}}
        chunk = {'path': 'save.ts', 'line': 1, 'offset': 0, 'source': 'save()'}
        with tempfile.TemporaryDirectory() as folder, patch.object(screen, 'api', return_value=response):
            with self.assertRaises(screen.ScoringFailure) as raised:
                screen.score_chunk('chat', 'test-model', 'upload', chunk, Path(folder))
            self.assertEqual(raised.exception.charged_usd, .02)
            self.assertEqual(list(Path(folder).iterdir()), [])

    def test_ranking_keeps_strongest_chunk_and_stable_ties(self):
        rows = [{'path': 'b.ts', 'score': .7}, {'path': 'a.ts', 'score': .9}, {'path': 'b.ts', 'score': .9}]
        self.assertEqual([(row['path'], row['score']) for row in screen.rank(rows)], [('a.ts', .9), ('b.ts', .9)])

    def test_invalid_scores_fail_explicitly(self):
        for invalid in [float('nan'), float('inf'), -1, 2, True, '0.8']:
            with self.assertRaises(ValueError): screen.check_score(invalid)

class InstallerChecks(unittest.TestCase):
    def test_install_from_linked_skills_directory_preserves_source(self):
        spec = importlib.util.spec_from_file_location('installer', Path(__file__).with_name('install.py'))
        installer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(installer)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            home = root/'home'
            home.mkdir()
            store = root/'store'
            store.mkdir()
            try:
                os.symlink(store, home/'skills', target_is_directory=True)
            except OSError as error:
                self.skipTest('Directory symlink unavailable: ' + str(error))
            source = store/'requirements-blast-radius'
            (source/'scripts').mkdir(parents=True)
            (source/'SKILL.md').write_bytes(b'fixture')
            (source/'scripts'/'prompt-hook.cjs').write_bytes(b'fixture')
            installer.install(source, home, 'claude', root/'backup')
            self.assertEqual((source/'SKILL.md').read_bytes(), b'fixture')
            self.assertEqual((home/'skills'/'requirements-blast-radius'/'SKILL.md').read_bytes(), b'fixture')

    def test_install_preserves_settings_and_is_idempotent(self):
        spec = importlib.util.spec_from_file_location('installer', Path(__file__).with_name('install.py'))
        installer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(installer)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            home = root/'home'
            home.mkdir()
            settings = {'model': 'keep', 'permissions': {'allow': ['keep']}, 'hooks': {'Stop': [{'hooks': [{'type': 'command', 'command': 'keep'}]}]}}
            (home/'settings.json').write_text(json.dumps(settings))
            source = root/'requirements-blast-radius'
            (source/'scripts').mkdir(parents=True)
            (source/'SKILL.md').write_text('fixture')
            (source/'scripts'/'prompt-hook.cjs').write_text('fixture')
            installer.install(source, home, 'claude', root/'backup')
            stale = home/'skills'/'requirements-blast-radius'/'obsolete.py'
            stale.write_text('obsolete')
            installer.install(source, home, 'claude', root/'backup2')
            self.assertFalse(stale.exists())
            installer.install(home/'skills'/'requirements-blast-radius', home, 'claude', root/'backup3')
            result = json.loads((home/'settings.json').read_text())
            self.assertEqual(result['model'], settings['model'])
            self.assertEqual(result['permissions'], settings['permissions'])
            self.assertEqual(result['hooks']['Stop'], settings['hooks']['Stop'])
            self.assertNotIn('UserPromptSubmit', result['hooks'])
            self.assertEqual((home/'skills'/'requirements-blast-radius'/'SKILL.md').read_text(), 'fixture')

if __name__ == '__main__': unittest.main()
