"""Behavior checks for the public source boundary, ranking, and cache."""
import importlib.util
import json
import os
from pathlib import Path
from contextlib import nullcontext, redirect_stderr, redirect_stdout
from io import StringIO
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
from unittest.mock import MagicMock, patch

spec = importlib.util.spec_from_file_location('screen', Path(__file__).with_name('screen.py'))
screen = importlib.util.module_from_spec(spec)
spec.loader.exec_module(screen)

class ScreenChecks(unittest.TestCase):
    def test_credentials_failures_write_a_receipt_and_public_missing_key_skips(self):
        for scope, status in [('project', None), ('user', None), ('public', None),
                              ('project', 401), ('project', 403)]:
            with self.subTest(scope=scope, http_status=status), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                home = root/'home'
                screen.git(root, 'init', '-q')
                (root/'save.py').write_text('save = True', encoding='utf-8')
                screen.git(root, 'add', 'save.py')
                screen.git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
                           'commit', '-qm', 'fixture')
                if scope != 'public':
                    config = (home if scope == 'user' else root)/'.geppetto/config.json'
                    screen.save_json(config, {'screen': {'shareSource': True}})
                request = root/'request.txt'
                request.write_text('Save the report', encoding='utf-8')
                output = root/'result.json'
                args = ['--repo', folder, '--request-file', str(request), '--output', str(output),
                        '--cache', str(root/'cache'), '--model', 'fixture', '--session', 'fixture', '--turn', 'active']
                env = {**os.environ, 'HOME': str(home), 'USERPROFILE': str(home)}
                env.pop('OPENROUTER_API_KEY', None)
                if status:
                    env['OPENROUTER_API_KEY'] = 'fixture-secret'
                if scope == 'project' and status is None:
                    # Exercise the real supervisor and worker for the early failure path.
                    completed = subprocess.run([sys.executable, '-B', screen.__file__, *args], env=env,
                                               capture_output=True, text=True, timeout=15,
                                               creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
                    code, stdout = completed.returncode, completed.stdout
                else:
                    with patch.dict(os.environ, env, clear=True), patch.object(screen, 'public_remote', return_value=True), \
                         patch.object(screen, 'api', side_effect=RuntimeError(f'OpenRouter HTTP {status}')) as provider, \
                         redirect_stdout(StringIO()) as captured:
                        code = screen.main(args, supervise=False)
                        self.assertEqual(provider.call_count, int(status is not None))
                    stdout = captured.getvalue()
                public = scope == 'public'
                self.assertEqual(code, 0 if public else 1, stdout)
                result = json.loads(output.read_text(encoding='utf-8'))
                receipt = json.loads((root/'.git/geppetto/hook-events.jsonl').read_text(encoding='utf-8'))
                self.assertEqual(result['screenRun'], receipt['runId'])
                self.assertFalse(result['complete'])
                if public:
                    self.assertTrue(result['skipped'])
                    self.assertEqual(receipt['status'], 'skipped')
                else:
                    self.assertEqual((result['status'], result['stage']), ('failed', 'credentials'))
                    self.assertEqual((receipt['status'], receipt['stage']), ('failed', 'credentials'))
                    self.assertEqual(result['reason'], receipt['reason'])
                    self.assertIn(f'HTTP {status}' if status else f'{scope} scope', result['reason'])
                    self.assertIn('Stop and ask the user', result['reason'])
                    self.assertNotIn('Continue with lexical search', stdout)
                    for text in (stdout, json.dumps(result), json.dumps(receipt)):
                        self.assertNotIn('fixture-secret', text)
                        self.assertNotIn('Save the report', text)

    def test_cached_scores_do_not_count_as_fresh_provider_successes(self):
        for status in (401, 403):
            for outcome in ('failed', 'completed', 'partial'):
                with self.subTest(status=status, outcome=outcome), tempfile.TemporaryDirectory() as folder:
                    root = Path(folder)
                    cache = root/'cache'
                    request = root/'request.txt'
                    request.write_text('Save the report', encoding='utf-8')
                    output = root/'result.json'
                    screen.git(root, 'init', '-q')
                    for name in ('cached.py', 'fresh.py', 'rejected.py'):
                        (root/name).write_text(f'# {name}', encoding='utf-8')
                    screen.git(root, 'add', '.')
                    screen.git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
                               'commit', '-qm', 'fixture')
                    _, chunks = screen.inventory(root, 'HEAD', 1000)
                    response = {'model': 'fixture', 'answers': {
                        'relevant': {'type': 'noul', 'noul': .8},
                        'reason': {'type': 'choice', 'choice': 'capability'}}}
                    cache.mkdir()
                    with patch.object(screen, 'api', return_value=response):
                        for chunk in chunks:
                            if outcome == 'completed' or chunk['path'] == 'cached.py':
                                screen.score_chunk('decisions', 'fixture', 'Save the report', chunk, cache)

                    def provider(endpoint, payload, **kwargs):
                        if outcome == 'partial' and payload['state']['file']['path'] == 'fresh.py':
                            return response
                        raise RuntimeError(f'OpenRouter HTTP {status}')

                    args = ['--repo', folder, '--request-file', str(request), '--output', str(output),
                            '--cache', str(cache), '--model', 'fixture', '--session', 'fixture', '--turn', 'active']
                    with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'fixture-secret'}), \
                         patch.object(screen, 'share_source', return_value=(True, 'project')), \
                         patch.object(screen, 'api', side_effect=provider) as api, redirect_stdout(StringIO()):
                        code = screen.main(args, supervise=False)
                    result = json.loads(output.read_text(encoding='utf-8'))
                    receipt = json.loads((root/'.git/geppetto/hook-events.jsonl').read_text(encoding='utf-8'))
                    self.assertEqual(api.call_count, 0 if outcome == 'completed' else 2)
                    self.assertEqual(result['cached_chunks'], 3 if outcome == 'completed' else 1)
                    self.assertEqual(code, 0 if outcome == 'completed' else 1)
                    self.assertEqual(receipt['status'], outcome)
                    self.assertEqual(result['complete'], outcome == 'completed')
                    if outcome == 'failed':
                        self.assertEqual((result['status'], result['stage']), ('failed', 'credentials'))
                        self.assertEqual(receipt['stage'], 'credentials')
                        self.assertIn(f'HTTP {status}', result['reason'])

    def test_anonymous_catalog_http_error_diagnostic_keeps_only_the_status(self):
        response = urllib.error.HTTPError(screen.CATALOG_ROUTE, 403, 'private reason',
                                         {'X-Private': 'secret header'}, StringIO('secret body'))
        with patch.object(screen.urllib.request, 'urlopen', side_effect=response):
            with self.assertRaisesRegex(RuntimeError, r'^OpenRouter catalog HTTP 403$'):
                screen.decisions_catalog()

    def test_repository_at_default_home_uses_user_scope(self):
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            screen.save_json(home/'.geppetto/config.json', {'screen': {'shareSource': True}})
            with patch.object(Path, 'home', return_value=home):
                self.assertEqual(screen.share_source(home), (True, 'user'))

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
            env = {**os.environ, 'PYTHONPATH': folder, 'SCREEN_TEST_ROOT': folder,
                   'OPENROUTER_API_KEY': 'synthetic-timeout-fixture'}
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

    def test_supervisor_uses_observed_auth_rejection_before_timeout(self):
        from types import SimpleNamespace
        for status, uncached in ((401, 0), (403, 0), (403, 1)):
            with self.subTest(status=status, uncached=uncached), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                output = root/'result.json'
                args = SimpleNamespace(repo=folder, turn='active', mode='decisions', timeout_seconds=1,
                                       output=str(output), _revision='a'*40, _receipt_log=root/'receipt.json')
                elapsed = 0

                def child(command, **kwargs):
                    checkpoint = Path(command[command.index('--checkpoint') + 1])

                    def wait(timeout):
                        nonlocal elapsed
                        if elapsed == 0:
                            screen.publish_checkpoint(checkpoint, {
                                'auth_rejection': f'OpenRouter HTTP {status}', 'uncached_completed': uncached,
                                'completed_chunks': uncached + 1, 'chunk_count': 3,
                            })
                        elapsed += timeout
                        raise subprocess.TimeoutExpired(command, timeout)

                    return SimpleNamespace(wait=wait, poll=lambda: None)

                with patch.object(screen, 'prepare_receipt'), patch.object(screen, 'stop_worker'), \
                     patch.object(screen.subprocess, 'Popen', side_effect=child), \
                     patch.object(screen.time, 'perf_counter', side_effect=lambda: elapsed), \
                     redirect_stderr(StringIO()), redirect_stdout(StringIO()):
                    code = screen.supervised_screen(args, [])
                result = json.loads(output.read_text(encoding='utf-8'))
                receipt = json.loads(args._receipt_log.read_text(encoding='utf-8'))
                self.assertEqual(code, 0 if uncached else 1)
                self.assertEqual(receipt['stage'], 'timeout' if uncached else 'credentials')
                self.assertEqual(result['status'], 'timed-out' if uncached else 'failed')
                self.assertEqual(result['screenRun'], receipt['runId'])
                if not uncached:
                    self.assertIn(f'HTTP {status}', result['reason'])

    def test_worker_checkpoints_auth_rejection_and_fresh_progress_before_the_next_result(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            chunks = [{'path': name, 'offset': 0, 'source': 'fixture'} for name in ('a.py', 'b.py', 'c.py', 'd.py', 'e.py')]
            args = SimpleNamespace(mode='decisions', model='fixture', workers=1, retries=0, checkpoint=folder)
            rows = [{'cached': True}], [{'cached': False}], [{'cached': False}]
            rejection = 'OpenRouter HTTP 403'

            def as_completed(futures):
                for index, future in enumerate(futures):
                    if index == 0:
                        future.set_exception(RuntimeError(rejection))
                    else:
                        future.set_result({'cached': index == 1})
                    yield future
                    if index < 4:
                        progress = screen.read_checkpoint(root)
                        self.assertEqual(progress['auth_rejection'], rejection)
                        self.assertEqual(progress['uncached_completed'], max(0, index - 1))

            with patch.object(screen.concurrent.futures, 'ThreadPoolExecutor') as executor, \
                 patch.object(screen.concurrent.futures, 'as_completed', side_effect=as_completed):
                executor.return_value.__enter__.return_value.submit.side_effect = screen.concurrent.futures.Future
                executor.return_value.__enter__.return_value.submit.side_effect = lambda *args: screen.concurrent.futures.Future()
                screen.screen_provider(args, 'Save files', chunks, root, [], [], time.perf_counter(), {})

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

    def test_admission_recovers_concurrency_after_clean_completions(self):
        elapsed = 0.0

        def wait(timeout):
            nonlocal elapsed
            elapsed += timeout

        admission = screen.ProviderAdmission(8)
        with patch.object(screen.time, 'perf_counter', side_effect=lambda: elapsed), \
             patch.object(admission.condition, 'wait', side_effect=wait):
            first = admission.enter()
            admission.leave(first, retry_after=2)
            self.assertEqual(admission.workers, 4)
            # Clean completions after cooldown recover concurrency additively back to max_workers.
            for _ in range(40):
                admitted = admission.enter()
                admission.leave(admitted)
            self.assertEqual(admission.workers, 8)
            # Soft headerless 429 steps down gently and still recovers.
            admitted = admission.enter()
            admission.leave(admitted, retry_after=0.5, soft_rate_limit=True)
            self.assertEqual(admission.workers, 6)
            for _ in range(20):
                admitted = admission.enter()
                admission.leave(admitted)
            self.assertEqual(admission.workers, 8)

    def test_mixed_rate_limit_bursts_apply_the_hard_cap_in_either_order(self):
        for first_soft in (True, False):
            with self.subTest(first_soft=first_soft), patch.object(screen.time, 'perf_counter', return_value=1):
                admission = screen.ProviderAdmission(8)
                first, second = admission.enter(), admission.enter()
                admission.leave(first, retry_after=1, soft_rate_limit=first_soft)
                self.assertEqual(admission.workers, 6 if first_soft else 4)
                admission.leave(second, retry_after=3, soft_rate_limit=not first_soft)
                self.assertEqual(admission.workers, 4)
                self.assertEqual(admission.min_workers, 4)
                self.assertEqual(admission.resume_at, 4)

    def test_work_admitted_before_cooldown_does_not_count_toward_recovery(self):
        admission = screen.ProviderAdmission(8)
        with patch.object(screen.time, 'perf_counter', return_value=1) as clock:
            admitted = [admission.enter() for _ in range(5)]
            admission.leave(admitted.pop(), retry_after=2)
            clock.return_value = 4
            for started in admitted:
                admission.leave(started)
            self.assertEqual(admission.workers, 4)
            for _ in range(4):
                admission.leave(admission.enter())
            self.assertEqual(admission.workers, 5)
            self.assertEqual(admission.min_workers, 4)

    def test_local_help_does_not_initialize_tls(self):
        with tempfile.TemporaryDirectory() as folder:
            env = {**os.environ, 'SSLKEYLOGFILE': str(Path(folder)/'missing'/'keys.log')}
            result = subprocess.run([sys.executable, '-B', screen.__file__, '--help'], env=env,
                                    capture_output=True, text=True,
                                    creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('--inventory-only', result.stdout)

    def test_proxy_retries_create_fresh_https_requests(self):
        requests = []

        def urlopen(request, **kwargs):
            requests.append(request)
            self.assertEqual(request.type, 'https')
            self.assertEqual(json.loads(request.data), {'model': 'fixture'})
            if len(requests) < 3:
                request.type = 'fixture transport mutation'
                raise urllib.error.HTTPError(request.full_url, 503, 'unavailable', {}, None)
            return screen.io.BytesIO(b'{}')

        with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'synthetic'}), \
             patch.object(screen.urllib.request, 'getproxies', return_value={'https': 'http://proxy.invalid'}), \
             patch.object(screen.urllib.request, 'urlopen', side_effect=urlopen), \
             patch.object(screen.time, 'sleep'):
            screen.api('/fixture', {'model': 'fixture'}, retries=2)
        self.assertEqual(len({id(request) for request in requests}), 3)

    def test_direct_transport_never_replays_after_headers(self):
        connection = MagicMock()
        success = MagicMock(status=200, will_close=False)
        success.read.return_value = b'{}'
        success.__enter__.return_value = success
        truncated = MagicMock(status=200, will_close=False)
        truncated.read.side_effect = ConnectionResetError('body was interrupted')
        connection.getresponse.side_effect = [success, truncated]
        truncated.__enter__.return_value = truncated
        with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'synthetic'}), \
             patch.object(screen.urllib.request, 'getproxies', return_value={}), \
             patch.object(screen.http.client, 'HTTPSConnection', return_value=connection) as connect:
            screen.close_connections()
            try:
                screen.api('/fixture', {}, retries=0)
                with self.assertRaises(ConnectionResetError):
                    screen.api('/fixture', {}, retries=0)
                self.assertEqual(connection.request.call_count, 2)
                self.assertEqual(connect.call_count, 1)
                truncated.__exit__.assert_called_once()
                connection.close.assert_called_once()
            finally:
                screen.close_connections()

    def test_direct_transport_preserves_error_status_when_body_cannot_be_read(self):
        for status in (302, 429, 502, 503, 504):
            with self.subTest(status=status):
                connection = MagicMock()
                headers = {'Retry-After': '3'}
                response = MagicMock(status=status, reason='fixture', headers=headers, will_close=False)
                response.__enter__.return_value = response
                response.read.side_effect = screen.http.client.IncompleteRead(b'partial')
                connection.getresponse.return_value = response
                with patch.object(screen.urllib.request, 'getproxies', return_value={}), \
                     patch.object(screen.http.client, 'HTTPSConnection', return_value=connection):
                    screen.close_connections()
                    try:
                        request = screen.urllib.request.Request('https://example.invalid/', data=b'{}')
                        with self.assertRaises(urllib.error.HTTPError) as raised:
                            screen.open_request(request)
                        self.assertEqual(raised.exception.code, status)
                        self.assertEqual(raised.exception.headers, headers)
                        response.read.assert_called_once_with()
                        response.__exit__.assert_called_once()
                        connection.close.assert_called_once()
                    finally:
                        screen.close_connections()

    def test_open_request_reuses_keep_alive_and_recovers_before_sending(self):
        import http.client
        from email.message import Message
        from types import SimpleNamespace

        created = []

        class FakeConnection:
            def __init__(self, host, port=None, timeout=None, context=None):
                self.host = host
                self.port = port
                self.calls = 0
                self.closed = False
                created.append(self)

            def request(self, method, path, body=None, headers=None):
                self.calls += 1
                if len(created) == 1 and self.calls == 3:
                    raise http.client.CannotSendRequest('connection cannot send')

            def getresponse(self):
                headers = Message()
                if len(created) == 2 and self.calls == 2:
                    headers['Retry-After'] = '3'
                    return nullcontext(SimpleNamespace(status=429, reason='Too Many Requests', headers=headers,
                                                        will_close=False, read=lambda: b'{"error":"rate"}'))
                return nullcontext(SimpleNamespace(status=200, reason='OK', headers=headers,
                                                    will_close=False, read=lambda: b'{"ok":true}'))

            def close(self):
                self.closed = True

        req = screen.urllib.request.Request('https://openrouter.ai/api/alpha/decisions',
                                            data=b'{}', headers={'Content-Type': 'application/json'})
        screen.close_connections()
        try:
            with patch.object(screen.urllib.request, 'getproxies', return_value={}), \
                 patch.object(screen.http.client, 'HTTPSConnection', FakeConnection):
                with screen.open_request(req, timeout=30) as first, screen.open_request(req, timeout=30) as second:
                    self.assertEqual((json.load(first)['ok'], json.load(second)['ok']), (True, True))
                self.assertEqual(len(created), 1)
                with screen.open_request(req, timeout=30) as third:
                    self.assertTrue(json.load(third)['ok'])
                self.assertEqual(len(created), 2)
                self.assertTrue(created[0].closed)
                with self.assertRaises(urllib.error.HTTPError) as raised:
                    screen.open_request(req, timeout=30)
                self.assertEqual((raised.exception.code, raised.exception.headers.get('Retry-After')), (429, '3'))
                self.assertFalse(created[1].closed)
            with patch.object(screen.urllib.request, 'getproxies', return_value={'https': 'http://proxy.invalid:8080'}), \
                 patch.object(screen.urllib.request, 'urlopen', return_value=screen.io.BytesIO(b'{"proxied":true}')) as urlopen:
                with screen.open_request(req, timeout=30) as proxied:
                    self.assertTrue(json.load(proxied)['proxied'])
                self.assertEqual(urlopen.call_count, 1)
        finally:
            screen.close_connections()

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
             patch.object(screen, 'open_request', side_effect=[BytesIO(b'{}'), BytesIO(b'{}')]):
            screen.api('/fixture', {'model': 'model:free'}, retries=0)
            screen.api('/fixture', {'model': 'model:paid'}, retries=0)
            self.assertEqual(reserve.call_count, 1)

    def test_503_is_retried_but_other_http_errors_are_terminal(self):
        from io import BytesIO
        response = BytesIO(b'{"model":"fixture"}')
        unavailable = urllib.error.HTTPError('https://example.invalid', 503, 'unavailable', {}, None)
        with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'synthetic'}), patch.object(screen, 'open_request', side_effect=[unavailable, response]) as transport, patch.object(screen.time, 'sleep'):
            self.assertEqual(screen.api('/fixture', {}, retries=1)['model'], 'fixture')
            self.assertEqual(transport.call_count, 2)
        for status in [401, 502, 503, 504]:
            error = urllib.error.HTTPError('https://example.invalid', status, 'failure', {}, None)
            with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'synthetic'}), patch.object(screen, 'open_request', side_effect=error) as transport, patch.object(screen.time, 'sleep'):
                with self.assertRaisesRegex(RuntimeError, f'HTTP {status}'):
                    screen.api('/fixture', {}, retries=1)
                self.assertEqual(transport.call_count, 2 if status in {502, 503, 504} else 1)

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
             patch.object(screen, 'open_request', side_effect=transport), \
             patch.object(screen.time, 'sleep', side_effect=sleep), \
             patch.object(screen.time, 'perf_counter', side_effect=lambda: elapsed):
            response = screen.api('/fixture', {}, retries=1)
        self.assertEqual(response['rate_limits'], 1)
        self.assertEqual(response['queue_seconds'], 7)
        self.assertEqual(response['provider_request_seconds'], 2)
        self.assertNotIn('model_seconds', response)

    def test_headerless_429_with_admission_uses_soft_backoff_and_recovers(self):
        from io import BytesIO
        elapsed = 0.0
        calls = 0

        def wait(timeout):
            nonlocal elapsed
            elapsed += timeout

        def transport(request, **kwargs):
            nonlocal calls, elapsed
            calls += 1
            elapsed += 0.2
            if calls == 1:
                raise urllib.error.HTTPError(request.full_url, 429, 'limited', {}, None)
            return BytesIO(b'{"id":"gen-synthetic","usage":{"cost":0.01}}')

        admission = screen.ProviderAdmission(8)
        with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'synthetic'}), \
             patch.object(screen, 'open_request', side_effect=transport), \
             patch.object(screen, 'soft_rate_limit_delay', return_value=0.5), \
             patch.object(screen.time, 'perf_counter', side_effect=lambda: elapsed), \
             patch.object(admission.condition, 'wait', side_effect=wait):
            response = screen.api('/fixture', {}, retries=2, admission=admission)
        self.assertEqual(response['rate_limits'], 1)
        self.assertAlmostEqual(response['queue_seconds'], 0.5)
        self.assertEqual(admission.workers, 6)

    def test_retried_503_cost_gaps_survive_a_later_transport_failure(self):
        for status in (502, 503, 504):
            with self.subTest(status=status):
                unavailable = urllib.error.HTTPError('https://example.invalid', status, 'unavailable', {}, None)
                with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'synthetic'}), \
                     patch.object(screen, 'open_request', side_effect=[unavailable, urllib.error.URLError('synthetic')]), \
                     patch.object(screen.time, 'sleep'):
                    with self.assertRaises(urllib.error.URLError) as raised:
                        screen.api('/fixture', {}, retries=1)
                self.assertEqual(raised.exception.retry503s, 1)
                totals = screen.progress_totals([], [raised.exception.transport])
                self.assertEqual(totals['unknown_charge_errors'], 2)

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
