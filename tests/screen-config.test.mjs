import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { appendRecord } from '../skills/geppetto-adopt/scripts/common.mjs';
import { handleEvent, recordTurn } from '../skills/geppetto-adopt/scripts/hook.mjs';
import { readTurnState } from '../skills/geppetto-adopt/scripts/turn-messages.mjs';
import { screenRunMismatch, screenSourceStatus } from '../skills/geppetto-adopt/scripts/screen-config.mjs';
import { defaultTurnChecks } from '../skills/geppetto-adopt/scripts/turn-checks.mjs';
import { config, fixture, get, git, invoke, put, repo, restoreEnv } from './helpers.mjs';

test('the project override wins and an unconfigured public origin is checked anonymously', async t => {
  const root = fixture(t), home = fixture(t);
  git(root, ['init', '-q']);
  git(root, ['remote', 'add', 'origin', 'ssh://git@github.com/example/public-project.git']);
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.github.com/repos/example/public-project');
    assert.equal(options.headers.authorization, undefined);
    return Response.json({ private: false, full_name: 'example/public-project' });
  });
  assert.equal((await screenSourceStatus(root, { home })).scope, 'public');
  put(home, '.geppetto/config.json', { screen: { shareSource: true } });
  assert.equal((await screenSourceStatus(root, { home })).scope, 'user');
  put(root, '.geppetto/config.json', { screen: { shareSource: false } });
  assert.equal((await screenSourceStatus(root, { home })).shareSource, false);
  assert.equal(fetch.mock.callCount(), 1);
});

for (const [scope, harness] of [['project', 'codex'], ['user', 'codex'], ['public', 'codex'], ['project', 'claude']]) {
  test(`the substantial turn gate handles an absent key at ${scope} scope in ${harness}`, async t => {
    const root = fixture(t), home = fixture(t), saved = { ...process.env };
    t.after(() => restoreEnv(saved));
    Object.assign(process.env, { HOME: home, USERPROFILE: home });
    delete process.env.OPENROUTER_API_KEY;
    for (const args of [['init', '-q'], ['config', 'user.name', 'Fixture'], ['config', 'user.email', 'fixture@example.invalid']]) git(root, args);
    put(root, '.geppetto/config.json', config());
    if (scope !== 'public') put(scope === 'project' ? root : home, '.geppetto/config.json', { ...config(), screen: { shareSource: true } });
    else {
      git(root, ['remote', 'add', 'origin', 'https://github.com/example/public-project']);
      t.mock.method(globalThis, 'fetch', async () => Response.json({ private: false, full_name: 'example/public-project' }));
    }
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'fixture']);
    const transcript = resolve(home, 'codex.jsonl');
    const message = 'Update application reports.';
    put(home, transcript, JSON.stringify(harness === 'codex'
      ? { type: 'event_msg', payload: { type: 'user_message', message } }
      : { type: 'user', message: { role: 'user', content: message } }) + '\n');
    const ctx = { cwd: root, session_id: 'no-key', transcript_path: transcript, hook_event_name: 'UserPromptSubmit' };
    await handleEvent(ctx, { harness });
    const { turn } = await readTurnState(root, ctx.session_id);
    const decision = { requirements: { changes: true, what: 'Update application reports.', foundation: false },
      feedback: { applies: false }, frustration: { applies: false } };
    const edit = () => handleEvent({ ...ctx, hook_event_name: 'PreToolUse', tool_name: 'Bash',
      tool_input: { command: 'touch report.mjs' } }, { harness });
    if (harness === 'claude') {
      assert.equal((await edit()).hookSpecificOutput?.permissionDecision, 'deny');
      assert.deepEqual(await edit(), {});
    }
    if (scope === 'public') {
      await recordTurn(root, ctx.session_id, turn, decision);
    } else {
      await assert.rejects(recordTurn(root, ctx.session_id, turn, decision),
        new RegExp(`enabled at ${scope} scope.*OPENROUTER_API_KEY.*Stop and ask the user.*authorize skipping`));
      assert.equal((await edit()).hookSpecificOutput?.permissionDecision, 'deny');
      assert.equal((await edit()).hookSpecificOutput?.permissionDecision, 'deny');
      const override = { override: { gate: 'edit', reason: 'The maintainer approved proceeding without semantic screening.' } };
      const recorded = invoke('hook.mjs', ['--record-turn', JSON.stringify(override),
        '--session', ctx.session_id, '--turn', turn], { cwd: root, home });
      assert.equal(recorded.status, 0, recorded.stderr);
    }
    assert.deepEqual(await edit(), {});
  });
}

test('the requirements gate prompts for the full spec with default and legacy policies', async t => {
  const legacy = { id: 'requirements', question: 'Does this change requirements?', skill: 'requirements-blast-radius' };
  for (const turnChecks of [undefined, [legacy], { checks: [legacy] }]) {
    const cwd = fixture(t), home = fixture(t);
    for (const args of [['init', '-q'], ['config', 'user.name', 'Fixture'], ['config', 'user.email', 'fixture@example.invalid']]) git(cwd, args);
    put(cwd, '.geppetto/config.json', { ...config(), memory: { choice: 'none' }, turnChecks,
      hooks: { reviewGate: { enabled: false } }, screen: { shareSource: false } });
    git(cwd, ['add', '.']);
    git(cwd, ['commit', '-qm', 'fixture']);
    const event = { cwd, session_id: 'spec-routing', turn_id: 'spec-turn' };
    const startup = await handleEvent({ ...event, hook_event_name: 'SessionStart' }, { home });
    const edit = await handleEvent({ ...event, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: {} }, { home });
    const delegate = await handleEvent({ ...event, session_id: 'delegate', hook_event_name: 'PreToolUse',
      tool_name: 'spawn_agent', tool_input: { message: 'Apply the approved simplifications.' } }, { home });
    for (const prompt of [startup.hookSpecificOutput.additionalContext, edit.hookSpecificOutput.permissionDecisionReason, delegate.hookSpecificOutput.permissionDecisionReason]) {
      assert.match(prompt, /requirements: [^\n]*\$geppetto-spec/);
      assert.match(prompt, /Geppetto Spec[^\n]*before[^\n]*implement[^\n]*delegat/i);
      assert.match(prompt, /even (?:for|when)[^\n]*approved/i);
      assert.match(prompt, /\$geppetto-spec[^\n]*before recording/i);
      assert.match(prompt, /true for cross-owner refactors/i);
      assert.match(prompt, /Step 0[^\n]*requirements\.screenRun/);
    }
  }
});

test('an eligible substantial turn with an adopted requirements policy needs a screen receipt for the current turn', async t => {
  const root = fixture(t), saved = { ...process.env };
  t.after(() => restoreEnv(saved));
  process.env.OPENROUTER_API_KEY = 'fixture';
  for (const args of [['init','-q'], ['config','user.name','Fixture'], ['config','user.email','fixture@example.invalid']]) git(root, args);
  const turnChecks = structuredClone(defaultTurnChecks);
  turnChecks.checks.find(check => check.id === 'requirements').skill = 'requirements-blast-radius';
  put(root, '.geppetto/config.json', { ...config(), turnChecks, screen: { shareSource: true } });
  put(root, 'source.mjs', 'export const data = true;');
  git(root, ['add','.']); git(root, ['commit','-qm','fixture']);
  const transcript = resolve(fixture(t), 'claude.jsonl');
  const prompt = (content, metadata = {}) => JSON.stringify({ type: 'user', message: { role: 'user', content }, ...metadata }) + '\n';
  put(root, transcript, prompt('Update application reports.'));
  const ctx = { cwd: root, session_id: 'screen',
    transcript_path: transcript, hook_event_name: 'UserPromptSubmit' };
  await handleEvent(ctx, { harness: 'claude' });
  const { turn } = await readTurnState(root, ctx.session_id);
  const bash = { ...ctx, hook_event_name: 'PreToolUse', tool_name: 'Bash',
    tool_input: { command: 'touch report.mjs' } };
  assert.equal((await handleEvent(bash, { harness: 'claude' })).hookSpecificOutput?.permissionDecision, 'deny');
  const decision = { requirements: { changes: true, what: 'Update application reports.', foundation: false },
    feedback: { applies: false }, frustration: { applies: false } };
  await assert.rejects(recordTurn(root, ctx.session_id, turn, decision), /requirements\.screenRun/);
  decision.requirements.screenRun = 'a'.repeat(32);
  const entry = { hook: 'requirementsScreen', runId: decision.requirements.screenRun, sessionId: ctx.session_id,
    turnId: turn, status: 'skipped', ts: new Date().toISOString(), mode: 'decisions', worktree: root,
    revision: git(root, ['rev-parse', 'HEAD']).stdout.trim() };
  for (const [index, [override, reason]] of [
    [{ status: 'skipped' }, /status/],
    [{ status: 'failed', stage: 'credentials', reason: 'OpenRouter rejected OPENROUTER_API_KEY (HTTP 401).' }, /failure stage/],
    [{ status: 'failed', stage: 'credentials', reason: 'OpenRouter rejected OPENROUTER_API_KEY (HTTP 403).' }, /failure stage/],
    [{ status: 'partial', stage: 'credentials' }, /failure stage/],
    [{ mode: 'chat' }, /mode/],
    [{ sessionId: 'old-session' }, /session mismatch/],
    [{ turnId: 'old-turn' }, /turn mismatch/],
    [{ revision: 'old-head' }, /revision/],
    [{ ts: new Date(0).toISOString() }, /older than the turn/],
    [{ ts: 'invalid' }, /invalid receipt timestamp/],
  ].entries()) {
    const runId = (index + 1).toString(16).repeat(32);
    decision.requirements.screenRun = runId;
    await appendFile(resolve(root, '.git/geppetto/hook-events.jsonl'), JSON.stringify({ ...entry, status: 'completed', ...override, runId }) + '\n');
    if (override.stage === 'credentials') {
      assert.match(await screenRunMismatch(root, runId, ctx.session_id, turn, 0), reason);
    }
    await assert.rejects(recordTurn(root, ctx.session_id, turn, decision), reason);
    if (override.status === 'failed' && override.stage === 'credentials') {
      assert.equal((await handleEvent(bash, { harness: 'claude' })).hookSpecificOutput?.permissionDecision, 'deny');
    }
  }
  const responseFile = resolve(root, 'result.json');
  put(root, 'request.txt', 'Update application reports.');
  const command = [
    'import importlib.util, sys',
    'spec = importlib.util.spec_from_file_location("screen", sys.argv.pop(1))',
    'screen = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(screen)',
    'fixture_home = screen.Path(sys.argv.pop(1))',
    'screen.Path.home = classmethod(lambda cls: fixture_home)',
    'screen.decisions_catalog = lambda: [{"id":"perplexity/pplx-decider-v1.2","pricing":{"prompt":"0.1"}}]',
    'screen.api = lambda endpoint, payload, *args, **kwargs: {"model":payload["model"],"answers":{"relevant":{"type":"noul","noul":0.8},"reason":{"type":"choice","choice":"capability"}}}',
    'raise SystemExit(screen.main(supervise=False))',
  ].join('\n');
  const override = 'perplexity/pplx-decider-v1.3:free';
  const fallback = 'perplexity/pplx-decider-v1.2';
  for (const [model, extraArgs, fallbackReason] of [
    [override, ['--model', override], null],
    [fallback, [], 'No paid Liquid Ultra model was listed by OpenRouter.'],
  ]) {
    if (model === override) {
      await appendFile(transcript, prompt('Keep the report filtering options.'));
    }
    const screen = spawnSync('python', ['-B', '-c', command,
      resolve(repo, 'skills/requirements-blast-radius/scripts/screen.py'),
      resolve(root, 'isolated-home'),
      '--repo', root, '--request-file', resolve(root, 'request.txt'), '--cache', resolve(root, 'cache'),
      '--session', ctx.session_id, '--output', responseFile, ...extraArgs],
    { cwd: root, windowsHide: true, encoding: 'utf8' });
    assert.equal(screen.status, 0, screen.stdout + screen.stderr);
    const response = JSON.parse(get(root, responseFile));
    const events = get(root, '.git/geppetto/hook-events.jsonl').trim().split('\n').map(line => JSON.parse(line));
    const receipt = events.find(event => event.runId === response.screenRun);
    assert.deepEqual(response.served_models, [model]);
    assert.equal(response.model_fallback_reason, fallbackReason);
    assert.equal(receipt.modelFallbackReason, fallbackReason);
    decision.requirements.screenRun = response.screenRun;
    if (model === override) {
      await handleEvent(bash, { harness: 'claude' });
      await appendFile(transcript, prompt('<task-notification>Background task finished.</task-notification>',
        { promptSource: 'system', turnOrigin: 'task_notification' }));
      await handleEvent(ctx, { harness: 'claude' });
      assert.equal((await readTurnState(root, ctx.session_id)).turn, turn);
    }
    const recorded = invoke('hook.mjs', ['--record-turn', JSON.stringify(decision),
      '--session', ctx.session_id, '--turn', turn], { cwd: root, env: { OPENROUTER_API_KEY: 'fixture' } });
    assert.equal(recorded.status, 0, recorded.stderr);
    assert.deepEqual(await handleEvent(bash, { harness: 'claude' }), {});
  }
});

test('the project install and screening integration suite passes', () => {
  const result = spawnSync('python', ['-B', 'skills/requirements-blast-radius/scripts/test_project.py'],
    { cwd: repo, windowsHide: true, encoding: 'utf8' });
  assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
});

test('provider screening checks credentials, paid selection, admission and the calibrated deadline', () => {
  const result = spawnSync('python', ['-B', 'skills/requirements-blast-radius/scripts/test_screen.py',
    'ScreenChecks.test_cached_scores_do_not_count_as_fresh_provider_successes',
    'ScreenChecks.test_anonymous_catalog_http_error_diagnostic_keeps_only_the_status',
    'ScreenChecks.test_repository_at_default_home_uses_user_scope',
    'ScreenChecks.test_supervisor_uses_observed_auth_rejection_before_timeout',
    'ScreenChecks.test_worker_checkpoints_auth_rejection_and_fresh_progress_before_the_next_result',
    'ScreenChecks.test_latest_decider_uses_filtered_catalog_and_daily_cache',
    'ScreenChecks.test_selected_model_is_checkpointed_before_chunk_cache_lookup',
    'ScreenChecks.test_rate_limit_honors_retry_after_and_reports_http_time_separately',
    'ScreenChecks.test_headerless_429_with_admission_uses_soft_backoff_and_recovers',
    'ScreenChecks.test_free_admission_keeps_spacing_when_a_cooldown_ends',
    'ScreenChecks.test_admission_recovers_concurrency_after_clean_completions',
    'ScreenChecks.test_mixed_rate_limit_bursts_apply_the_hard_cap_in_either_order',
    'ScreenChecks.test_work_admitted_before_cooldown_does_not_count_toward_recovery',
    'ScreenChecks.test_open_request_reuses_keep_alive_and_recovers_before_sending',
    'ScreenChecks.test_proxy_retries_create_fresh_https_requests',
    'ScreenChecks.test_direct_transport_never_replays_after_headers',
    'ScreenChecks.test_direct_transport_preserves_error_status_when_body_cannot_be_read',
    'ScreenChecks.test_local_help_does_not_initialize_tls',
    'ScreenChecks.test_503_is_retried_but_other_http_errors_are_terminal',
    'ScreenChecks.test_retried_503_cost_gaps_survive_a_later_transport_failure',
    'ScreenChecks.test_screen_budget_covers_the_repository_at_observed_provider_throughput',
    'ScreenChecks.test_supervisor_waits_for_calibrated_budget_but_honors_an_explicit_cap',
  ], { cwd: repo, windowsHide: true, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('brief-write-gate-screen: a slow screen produces a timeout receipt that admits an edit', async t => {
  const root = fixture(t), saved = { ...process.env };
  t.after(() => restoreEnv(saved));
  process.env.OPENROUTER_API_KEY = 'fixture';
  for (const args of [['init','-q'], ['config','user.name','Fixture'], ['config','user.email','fixture@example.invalid']]) git(root, args);
  put(root, '.geppetto/config.json', { ...config(), screen: { shareSource: true } });
  put(root, 'source.py', 'value = True');
  git(root, ['add','.']); git(root, ['commit','-qm','fixture']);
  const ctx = { cwd: root, session_id: 'slow-screen', turn_id: 'active' };
  await handleEvent({ ...ctx, hook_event_name: 'UserPromptSubmit' });
  put(root, 'request.txt', 'Update application reports.');
  put(root, 'sitecustomize.py', 'import http.client, time, urllib.request\nurllib.request.urlopen = lambda *a, **k: time.sleep(30)\nhttp.client.HTTPSConnection.request = lambda *a, **k: time.sleep(30)\n');
  const responseFile = resolve(root, 'result.json');
  const result = spawnSync('python', ['-B', resolve(repo, 'skills/requirements-blast-radius/scripts/screen.py'),
    '--repo', root, '--request-file', resolve(root, 'request.txt'), '--cache', resolve(root, 'cache'),
    '--session', ctx.session_id, '--output', responseFile, '--model', 'fixture', '--timeout-seconds', '8'],
  { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 20000, env: { ...process.env, PYTHONPATH: root } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(JSON.parse(get(root, 'result.manifest.json')).files.some(file => file.path === 'source.py'));
  const receipt = JSON.parse(get(root, responseFile));
  assert.equal(receipt.model, 'fixture');
  assert.equal(receipt.reason, 'screen timed out');
  assert.equal(receipt.complete, false);
  const decision = { requirements: { changes: true, what: 'Update application reports.', foundation: false, screenRun: receipt.screenRun },
    feedback: { applies: false }, frustration: { applies: false } };
  assert.deepEqual(await recordTurn(root, ctx.session_id, ctx.turn_id, decision), decision);
  assert.deepEqual(await handleEvent({ ...ctx, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: 'source.py' } }), {});
});
