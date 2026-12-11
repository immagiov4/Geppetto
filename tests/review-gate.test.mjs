import { turnStatePath } from '../skills/geppetto-adopt/scripts/turn-messages.mjs';
import { publicationTarget } from '../skills/geppetto-adopt/scripts/turn-checks.mjs';
import { projectDataPath } from '../skills/geppetto-adopt/scripts/project-records.mjs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { metricsAudit } from '../skills/geppetto-adopt/scripts/metrics-audit.mjs';
import assert from 'node:assert/strict';
import { chmodSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { scripts, fixture, put, get, git, invoke, config, reviewFixture, reviewMaterialFixture, invokeReview } from './helpers.mjs';
import { UsageError, withCommandDeadline } from '../skills/geppetto-adopt/scripts/common.mjs';
import { handleEvent, recordReview, recordTurn } from '../skills/geppetto-adopt/scripts/hook.mjs';

const lines = (n, prefix = 'line') => Array.from({ length: n }, (_, i) => `${prefix} ${i}\n`).join('');
test('global review hook leaves an unadopted repository alone', async t => {
  const cwd = fixture(t);
  for (const args of [['init', '-q'], ['config', 'user.name', 'Fixture'], ['config', 'user.email', 'fixture@example.invalid']]) assert.equal(git(cwd, args).status, 0);
  put(cwd, 'app.mjs', lines(40)); git(cwd, ['add', '.']); git(cwd, ['commit', '-qm', 'baseline']);
  const event = { cwd, session_id: 'unadopted', turn_id: 'one' };
  await handleEvent({ ...event, hook_event_name: 'UserPromptSubmit' });
  put(cwd, 'app.mjs', lines(100));
  assert.deepEqual(await handleEvent({ ...event, hook_event_name: 'Stop' }), {});
});
function project(t) {
  const cwd = fixture(t), nativeHome = fixture(t);
  for (const args of [['init', '-q'], ['config', 'user.name', 'Fixture'], ['config', 'user.email', 'fixture@example.invalid']]) assert.equal(git(cwd, args).status, 0);
  put(cwd, 'app.mjs', lines(40)); put(cwd, '.geppetto/config.json', config());
  git(cwd, ['add', '.']); git(cwd, ['commit', '-qm', 'baseline']);
  const send = async (hook_event_name, extra = {}) => {
    if (hook_event_name === 'Delivery') return send('Stop', { review_checkpoint: 'delivery', ...extra });
    const result = await handleEvent({ cwd, session_id: 'gate', turn_id: 'one', hook_event_name, ...extra }, { codexHome: nativeHome });
    if (hook_event_name === 'UserPromptSubmit') {
      await recordTurn(cwd, 'gate', extra.turn_id ?? 'one', { continuation: true });
    }
    return result;
  };
  const review = (outcome, evidence = reviewFixture(t, cwd, outcome, 'HEAD', nativeHome)) =>
    recordReview(cwd, 'HEAD', outcome, { evidence, session: 'gate', turn: 'one', codexHome: nativeHome });
  return { cwd, send, nativeHome, review };
}
test('local edits accumulate across turns until delivery, even while a delegate is running', async t => {
  const { cwd, send } = project(t);
  await send('UserPromptSubmit');
  put(cwd, 'app.mjs', lines(60));
  assert.deepEqual(await send('Stop'), {});
  await send('UserPromptSubmit', { turn_id: 'two' });
  const next = (kind, extra) => send(kind, { turn_id: 'two', ...extra });
  put(cwd, 'app.mjs', lines(80));
  const delegate = { tool_name: 'mcp__t3_code__delegate_task', tool_input: { role: 'review' } };
  const dispatch = await next('PreToolUse', delegate);
  assert.match(dispatch.hookSpecificOutput?.additionalContext ?? '', /run_review\.py/);
  await next('PostToolUse', { ...delegate, tool_response: { taskId: 'running' } });
  assert.deepEqual(await next('Stop'), {});
  const check = () => invoke('hook.mjs', ['--check-review', '--session', 'gate'], { cwd });
  assert.equal(check().status, 1);
  git(cwd, ['commit', '-qam', 'candidate']);
  const publish = (tool_name, command) => next('PreToolUse', { tool_name, tool_input: { command } });
  for (const [tool, command] of [['Bash', 'git push origin HEAD'], ['PowerShell', 'gh pr create'], ['mcp__t3_code__pull_request_create', '']]) {
    const result = await publish(tool, command);
    assert.equal(result.hookSpecificOutput?.permissionDecision, 'deny', tool);
    assert.match(result.hookSpecificOutput.permissionDecisionReason, /--record-review/);
  }
  assert.notEqual((await publish('Bash', 'git push --dry-run')).hookSpecificOutput?.permissionDecision, 'deny');
  assert.notEqual((await publish('Bash', 'echo "git push"')).hookSpecificOutput?.permissionDecision, 'deny');
  const waiver = ['--record-review', '--base', 'HEAD~1', '--session', 'gate', '--outcome', 'waived'];
  assert.equal(invoke('hook.mjs', waiver, { cwd }).status, 2);
  assert.equal(invoke('hook.mjs', [...waiver, '--reason', 'The maintainer declined review for this revision.'], { cwd }).status, 0);
  assert.equal(check().status, 0);
  assert.equal((await publish('mcp__t3_code__pull_request_create', '')).hookSpecificOutput?.permissionDecision, undefined);
  for (const command of ['git push origin HEAD > push.log', 'git push origin HEAD 2>&1']) {
    assert.equal(publicationTarget({ tool_name: 'Bash', tool_input: { command } }), 'HEAD');
  }
  put(cwd, 'app.mjs', lines(81));
  assert.equal(check().status, 1);
  assert.notEqual((await publish('Bash', 'git push origin HEAD')).hookSpecificOutput?.permissionDecision, 'deny');
  put(cwd, 'app.mjs', lines(40));
  git(cwd, ['commit', '-qam', 'restore']);
  put(cwd, 'app.mjs', lines(83));
  git(cwd, ['commit', '-qam', 'different candidate']);
  put(cwd, 'app.mjs', lines(40));
  assert.equal((await publish('Bash', 'git push')).hookSpecificOutput?.permissionDecision, 'deny');
  git(cwd, ['branch', 'topic']);
  git(cwd, ['checkout', '-q', '-f', 'HEAD~1']);
  for (const option of ['-q', '-f', '--push-option ci.skip']) {
    assert.equal((await publish('Bash', 'git push ' + option + ' origin topic')).hookSpecificOutput?.permissionDecision, 'deny');
  }
  git(cwd, ['checkout', '-q', 'topic']);
  put(cwd, 'app.mjs', lines(40));
  assert.equal((await next('Delivery')).decision, 'block');
  for (const command of ['git push origin HEAD topic', 'git push --all', 'git push origin +:', 'git push origin :', 'git push origin HEAD && git push other topic']) {
    assert.equal((await publish('Bash', command)).hookSpecificOutput?.permissionDecision, 'deny');
  }
  assert.equal(check().status, 1, 'a local revert cannot conceal the committed revision at delivery');
  assert.equal((await publish('Bash', 'gh pr create --head owner:topic')).hookSpecificOutput?.permissionDecision, 'deny');
});

test('native Git warns on agent commits, permits amend and checks actual outgoing revisions only for the agent', async t => {
  const { cwd, send } = project(t), remote = fixture(t);
  await send('UserPromptSubmit');
  assert.equal(git(remote, ['init', '--bare', '-q']).status, 0);
  const personal = { ...process.env };
  delete personal.CODEX_THREAD_ID;
  delete personal.GEPPETTO_SESSION_ID;
  const agent = (...args) => git(cwd, args, { env: { ...personal, CODEX_THREAD_ID: 'gate' } });
  for (const phase of ['pre-commit', 'pre-push']) {
    const file = '.git/hooks/' + phase;
    put(cwd, file, '#!/bin/sh\nnode "' + scripts.replaceAll('\\', '/') + '/hook.mjs" --git-review ' + phase + '\n');
    chmodSync(resolve(cwd, file), 0o755);
  }
  put(cwd, 'app.mjs', lines(90));
  assert.equal(agent('push', remote, 'HEAD:refs/heads/base').status, 0);
  agent('add', 'app.mjs');
  put(cwd, 'app.mjs', lines(40));
  const commit = agent('commit', '-qm', 'candidate');
  assert.equal(commit.status, 0, commit.stderr);
  assert.match(commit.stderr, /review.*before push/i);
  put(cwd, 'app.mjs', lines(93));
  assert.equal(agent('commit', '--amend', '-qa', '--no-edit').status, 0);
  put(cwd, '.git/info/attributes', 'app.mjs -diff\n');
  agent('tag', 'candidate');
  const missing = { ...personal, GEPPETTO_SESSION_ID: 'missing' };
  const lost = git(cwd, ['push', remote, 'HEAD:refs/heads/lost'], { env: missing });
  assert.notEqual(lost.status, 0);
  assert.match(lost.stderr, /active session/);
  const push = () => agent('push', '--tags', remote);
  assert.match(push().stderr, /independent review/);
  assert.equal(git(remote, ['tag']).stdout, '');
  assert.equal(git(cwd, ['push', remote, 'HEAD:refs/heads/manual'], { env: personal }).status, 0);
  assert.equal(invoke('hook.mjs', ['--record-review', '--base', 'HEAD~1', '--session', 'gate', '--outcome', 'waived',
    '--reason', 'The maintainer explicitly waived this candidate.'], { cwd }).status, 0);
  assert.equal(push().status, 0);
  assert.equal(git(remote, ['tag']).stdout.trim(), 'candidate');
});

test('direct publication includes Windows executable casing and all-tag pushes', () => {
  const target = command => publicationTarget({ tool_name: 'PowerShell', tool_input: { command } });
  assert.equal(target('Git.exe push origin topic'), 'topic');
  assert.equal(target('GH pr create'), 'HEAD');
  assert.equal(target('git push --tags'), null);
  assert.equal(target('git push origin tag heads/foo'), 'refs/tags/heads/foo');
});

test('ordinary local Stop permits an unreviewed edit above threshold', async t => {
  const { cwd, send } = project(t);
  await send('UserPromptSubmit');
  put(cwd, 'new.mjs', lines(40));
  assert.deepEqual(await send('Stop'), {});
  const journal = get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse);
  assert.equal(journal.findLast(row => row.hook === 'reviewGate').status, 'deferred');
});

test('untracked source blocks Codex delivery retries until an override, with a fresh check next turn', async t => {
  const { cwd, send } = project(t); await send('UserPromptSubmit');
  put(cwd, 'new.mjs', lines(40, 'new'));
  const blocked = await send('Delivery'); assert.equal(blocked.decision, 'block'); assert.match(blocked.reason, /Code changed without an independent review/);
  assert.equal(get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse).find(row => row.hook === 'reviewGate').lines, 40, 'runtime dotfiles must not inflate the source count');
  assert.equal((await send('Delivery', { stop_hook_active: true })).decision, 'block');
  const override = { override: { gate: 'stop', reason: 'The reviewer cannot reach this fixture.' } };
  assert.equal(invoke('hook.mjs', ['--record-turn', JSON.stringify(override), '--session', 'gate', '--turn', 'one'], { cwd }).status, 0);
  assert.deepEqual(await send('Delivery'), {});
  await send('UserPromptSubmit', { turn_id: 'two' }); put(cwd, 'new.mjs', lines(80, 'new'));
  assert.equal((await send('Delivery', { turn_id: 'two' })).decision, 'block');
  assert.equal(git(cwd, ['check-ignore', '.geppetto/reviews.jsonl']).status, 0);
  assert.match(get(cwd, projectDataPath(cwd, 'hook-events.jsonl')), /reviewGate/);
});

test('a checkout timeout offers and honors a recorded Stop override', async t => {
  const { cwd, send } = project(t);
  await send('UserPromptSubmit');
  const timedOutStop = extra => withCommandDeadline(1, async () => {
    await delay(5);
    return send('Stop', extra);
  });
  const blocked = await timedOutStop();
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.reason, /--record-turn.*"gate":"stop".*--session "gate" --turn "one"/);
  assert.deepEqual(await timedOutStop(), {}, 'a repeated checkout timeout cannot trap the turn');
  await send('UserPromptSubmit', { turn_id: 'two' });
  const error = 'Geppetto hook exceeded its execution budget.';
  const override = JSON.stringify({ override: { gate: 'stop', reason: error } });
  assert.equal(invoke('hook.mjs', ['--record-turn', override, '--session', 'gate', '--turn', 'two'], { cwd }).status, 0);
  assert.deepEqual(await timedOutStop({ turn_id: 'two' }), {}, 'the override clears the first timeout in that turn');
  const events = get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse);
  assert.equal(events.find(row => row.hook === 'completion').error, error);
  assert.equal(events.find(row => row.hook === 'gateOverride').reason, error);
});
test('matching review passes, small post-review edits pass, substantial post-review edits block', async t => {
  const { cwd, send, nativeHome } = project(t); await send('UserPromptSubmit'); put(cwd, 'app.mjs', lines(80));
  const recorded = invokeReview(t, cwd, 'passed', 'gate', 'one', nativeHome);
  assert.equal(recorded.status, 0, recorded.stderr); const record = JSON.parse(get(cwd, projectDataPath(cwd, 'reviews.jsonl')));
  assert.match(record.hash, /^[a-f\d]{64}$/); assert.match(record.base, /^[a-f\d]{40}$/); assert.equal(record.outcome, 'passed'); assert.ok(record.ts);
  assert.doesNotMatch(get(cwd, projectDataPath(cwd, 'reviews.jsonl')), /line 40/);
  assert.deepEqual(await send('Delivery'), {});
  put(cwd, 'app.mjs', lines(90)); assert.deepEqual(await send('Delivery'), {});
  put(cwd, 'app.mjs', lines(120)); assert.equal((await send('Delivery')).decision, 'block');
});
test('docs/tests-only changes pass, configurable exclusions and threshold apply', async t => {
  const { cwd, send } = project(t); await send('UserPromptSubmit');
  for (const file of ['docs/manual.txt', 'tests/app.mjs', 'app.test.mjs', 'README.md']) put(cwd, file, lines(40));
  assert.deepEqual(await send('Delivery'), {});
  assert.equal(get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse).find(row => row.hook === 'reviewGate').lines, 0);
  put(cwd, '.geppetto/config.json', { ...config(), hooks: { reviewGate: { enabled: true, threshold: 50, docGlobs: ['generated/**'], testGlobs: ['checks/**'] } } });
  await send('UserPromptSubmit', { turn_id: 'two' }); put(cwd, 'generated/app.mjs', lines(80)); put(cwd, 'checks/app.mjs', lines(80)); put(cwd, 'extra.mjs', lines(40));
  assert.deepEqual(await send('Delivery', { turn_id: 'two' }), {});
});
test('old dirty source passes; Codex requires a recorded override for delivery retries or a stated blocker', async t => {
  const { cwd, send } = project(t); put(cwd, 'app.mjs', lines(100)); await send('UserPromptSubmit');
  assert.deepEqual(await send('Delivery'), {});
  put(cwd, 'app.mjs', lines(140)); assert.equal((await send('Delivery', { stop_hook_active: true })).decision, 'block');
  await send('UserPromptSubmit', { turn_id: 'two' }); put(cwd, 'app.mjs', lines(180));
  assert.equal((await send('Delivery', { turn_id: 'two', last_assistant_message: 'Independent review blocked: the requested CLI is unavailable.' })).decision, 'block');
});
test('deletions and staged edits count, and an earlier matching review remains valid', async t => {
  const { cwd, send, nativeHome } = project(t); await send('UserPromptSubmit');
  put(cwd, 'app.mjs', lines(80)); git(cwd, ['add', 'app.mjs']);
  assert.equal(invokeReview(t, cwd, 'findings', 'gate', 'one', nativeHome).status, 0);
  put(cwd, 'app.mjs', lines(120));
  assert.equal(invokeReview(t, cwd, 'passed', 'gate', 'one', nativeHome).status, 0);
  put(cwd, 'app.mjs', lines(80)); assert.deepEqual(await send('Delivery'), {}, 'the first review matches again');
  await send('UserPromptSubmit', { turn_id: 'two' }); put(cwd, 'app.mjs', '');
  assert.equal((await send('Delivery', { turn_id: 'two' })).decision, 'block');
});
test('disabled review gate stays quiet and malformed threshold fails explicitly', async t => {
  const { cwd, send } = project(t);
  put(cwd, '.geppetto/config.json', { ...config(), hooks: { reviewGate: { enabled: false } } });
  await send('UserPromptSubmit'); put(cwd, 'new.mjs', lines(40)); assert.deepEqual(await send('Delivery'), {});
  put(cwd, '.geppetto/config.json', { ...config(), hooks: { reviewGate: { threshold: 0 } } });
  await assert.rejects(send('UserPromptSubmit'), /Invalid hooks.reviewGate/);
});
test('concurrent Codex delivery checks both require completion and record one first denial', async t => {
  const { cwd, send } = project(t); await send('UserPromptSubmit'); put(cwd, 'extra.mjs', lines(40));
  const results = await Promise.all([send('Delivery'), send('Delivery')]); assert.equal(results.filter(result => result.decision === 'block').length, 2);
  const events = get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.filter(row => row.hook === 'reviewGate').map(row => row.disposition), ['denied', 'retry-denied']);
});
test('a reviewed clean diff cannot hide a source file replaced by a directory or binary', async t => {
  for (const replacement of ['directory', 'binary']) {
    const { cwd, send, review } = project(t); await send('UserPromptSubmit');
    await review('passed');
    rmSync(resolve(cwd, 'app.mjs'));
    if (replacement === 'directory') mkdirSync(resolve(cwd, 'app.mjs')); else put(cwd, 'app.mjs', '\0binary');
    assert.equal((await send('Delivery')).decision, 'block');
  }
});

test('delegate findings recorded by CLI satisfy the gate through small fixes and clear a prior block', async t => {
  const { cwd, send, nativeHome } = project(t); await send('UserPromptSubmit'); put(cwd, 'app.mjs', lines(80));
  const blocked = await send('Delivery'); assert.match(blocked.reason, /--record-review.*--outcome/);
  const recorded = invokeReview(t, cwd, 'findings', 'gate', 'one', nativeHome);
  assert.equal(recorded.status, 0);
  assert.equal(JSON.parse(recorded.stdout).outcome, 'findings');
  assert.match(recorded.stderr, /\$receive-work-feedback.*Scope Checkpoint/);
  put(cwd, 'app.mjs', lines(85)); assert.deepEqual(await send('Delivery'), {});
  assert.equal(get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse).filter(row => row.hook === 'reviewGate').at(-1).status, 'below-threshold');
  put(cwd, 'app.mjs', lines(120));
  await send('UserPromptSubmit', { turn_id: 'next' }); put(cwd, 'app.mjs', lines(160));
  assert.equal((await send('Delivery', { turn_id: 'next' })).decision, 'block');
});

test('recorded findings share the delegated round and a verified pass resets the streak', async t => {
  const { cwd, send, review } = project(t);
  await send('UserPromptSubmit'); put(cwd, 'app.mjs', lines(41));
  const launch = id => send('PostToolUse', { tool_name: 'mcp__t3_code__delegate_task', tool_input: { role: 'review', mode: 'async' }, tool_use_id: id });
  const edit = () => send('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: 'app.mjs' } });
  const feedback = { applies: true, on: 'Review found a defect.', action: 'Confirmed the defect.' };
  await launch('first');
  await review('findings');
  assert.match((await edit()).hookSpecificOutput?.permissionDecisionReason ?? '', /Scope Checkpoint/);
  await recordTurn(cwd, 'gate', 'one', { feedback });
  const roundTwo = await launch('second');
  assert.match(roundTwo.hookSpecificOutput?.additionalContext ?? '', /#2/);
  await review('passed');
  assert.deepEqual(await edit(), {});
  const restarted = (await launch('third')).hookSpecificOutput?.additionalContext ?? '';
  assert.match(restarted, /Scope Checkpoint/);
  assert.doesNotMatch(restarted, /#\d+/);
});

test('worktree review records contribute to a new session and an unscoped pass clears its pending gate', async t => {
  const { cwd, send, nativeHome } = project(t);
  put(cwd, 'app.mjs', lines(41));
  for (const outcome of ['findings', 'findings']) {
    await recordReview(cwd, 'HEAD', outcome, { evidence: reviewFixture(t, cwd, outcome, 'HEAD', nativeHome), codexHome: nativeHome });
  }
  await send('UserPromptSubmit');
  const launch = await send('PostToolUse', { tool_name: 'mcp__t3_code__delegate_task', tool_input: { role: 'review' }, tool_use_id: 'next-review' });
  assert.match(launch.hookSpecificOutput?.additionalContext ?? '', /#3/);
  await recordReview(cwd, 'HEAD', 'passed', { evidence: reviewFixture(t, cwd, 'passed', 'HEAD', nativeHome), codexHome: nativeHome });
  assert.deepEqual(await send('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: 'app.mjs' } }), {});
});

test('a review assertion with no review evidence cannot clear a blocked delivery', async t => {
  const { cwd, send, nativeHome } = project(t); await send('UserPromptSubmit');
  put(cwd, 'new.mjs', lines(40, 'new'));
  assert.equal((await send('Delivery')).decision, 'block');
  const claimed = invoke('hook.mjs', ['--record-review', '--base', 'HEAD', '--outcome', 'passed',
    '--session', 'gate', '--turn', 'one'], { cwd });
  assert.equal(claimed.status, 2, claimed.stdout);
  const foreign = reviewFixture(t, cwd);
  const unsigned = invoke('hook.mjs', ['--record-review', '--base', 'HEAD', '--outcome', 'passed',
    '--session', 'gate', '--turn', 'one', '--evidence', foreign], { cwd, env: { CODEX_HOME: resolve(foreign, '.codex') } });
  assert.equal(unsigned.status, 2, unsigned.stdout);
  const stale = reviewFixture(t, cwd, 'passed', 'HEAD', nativeHome);
  put(cwd, 'new.mjs', lines(41, 'new'));
  const outdated = invoke('hook.mjs', ['--record-review', '--base', 'HEAD', '--outcome', 'passed',
    '--session', 'gate', '--turn', 'one', '--evidence', stale], { cwd, env: { CODEX_HOME: resolve(stale, '.codex') } });
  assert.equal(outdated.status, 2, outdated.stdout);
  assert.equal((await send('Delivery', { stop_hook_active: true })).decision, 'block');
});

test('valid standard and ultra lens evidence clears delivery with or without findings', async t => {
  const { cwd, send, nativeHome, review } = project(t);
  await send('UserPromptSubmit');
  for (const profile of ['standard', 'ultra']) {
    for (const outcome of ['passed', 'findings']) {
      put(cwd, 'app.mjs', lines(80, profile + outcome));
      const evidence = reviewFixture(t, cwd, outcome, 'HEAD', nativeHome, { strategy: 'lenses', profile });
      assert.equal((await review(outcome, evidence)).outcome, outcome, profile);
      assert.deepEqual(await send('Delivery'), {});
    }
  }
});

test('lens review recording rejects invalid stage sequences, reports and material seals', async t => {
  const { cwd, send, nativeHome, review } = project(t);
  await send('UserPromptSubmit');
  put(cwd, 'app.mjs', lines(80, 'updated'));
  const material = reviewMaterialFixture(cwd, 'HEAD');
  const primary = ['lens-correctness', 'lens-rules-tests'];
  const lenses = [...primary, 'gap-audit'];
  const cases = [
    { label: 'missing lens', stages: lenses.slice(1) },
    { label: 'missing standard gap', stages: primary },
    { label: 'missing ultra gap', profile: 'ultra', stages: [...primary, 'gap-logic'] },
    { label: 'wrong profile', profile: 'other' },
    { label: 'extra stage', stages: [...lenses, 'gap-logic'] },
    { label: 'unneeded verify', stages: [...lenses, 'verify'] },
    { label: 'missing single verifier decisions', outcome: 'findings', verifyResponses: { verify: { accepted_findings: [{ id: 'fixture' }] } } },
    { label: 'missing verify despite rejected report', candidates: [{ id: 'L1-1' }], stages: lenses },
    { label: 'substituted archived stage', archivedStages: { 'lens-correctness': 'lens-rules-tests' } },
    { label: 'late verify', outcome: 'findings', stages: [...lenses, 'gap-logic', 'verify'] },
    { label: 'mismatched report', outcome: 'findings', file: 'findings.json', mutate: report => {
      report.findings[0].id = 'changed';
    } },
    { label: 'tampered seal', file: 'metrics.json', mutate: metrics => {
      metrics.case_fingerprint['contract.md'] = '0'.repeat(64);
    } },
  ];
  for (const { label, outcome = 'passed', file, mutate, ...options } of cases) {
    const evidence = reviewFixture(t, cwd, outcome, 'HEAD', nativeHome, { material, strategy: 'lenses', ...options });
    if (file) {
      const document = JSON.parse(get(evidence, file));
      mutate(document);
      put(evidence, file, document);
    }
    const record = () => review(outcome, evidence);
    await assert.rejects(record, UsageError, label);
  }
  assert.equal((await send('Delivery')).decision, 'block');
});

test('sharded standard and ultra review evidence satisfies delivery for both outcomes', async t => {
  const { cwd, send, nativeHome, review } = project(t);
  await send('UserPromptSubmit');
  for (const [profile, shardCount] of [['standard', 2], ['ultra', 3]]) {
    for (const outcome of ['passed', 'findings']) {
      put(cwd, 'app.mjs', lines(80, profile + outcome));
      const options = { strategy: 'lenses', profile, shardCount };
      if (outcome === 'findings' || profile === 'ultra') {
        options.candidates = Array.from({ length: 20 }, (_, i) => ({ id: 'SH1-' + (i + 1) }));
        options.verifyStages = ['verify-1', 'verify-2'];
        if (outcome === 'findings') options.findings = [options.candidates.at(-1), options.candidates[0]];
      }
      const evidence = reviewFixture(t, cwd, outcome, 'HEAD', nativeHome, options);
      assert.equal((await review(outcome, evidence)).outcome, outcome, profile);
      assert.deepEqual(await send('Delivery'), {});
    }
  }
});

test('review recording binds the shard count in the native archives', async t => {
  const { cwd, send, nativeHome, review } = project(t);
  await send('UserPromptSubmit');
  put(cwd, 'app.mjs', lines(80, 'updated'));
  const material = reviewMaterialFixture(cwd, 'HEAD');
  const discovery = ['shard-1', 'shard-2', 'shard-3', 'gap-audit'];
  for (const [label, stages, count] of [
    ['omitted third shard', discovery.filter(stage => stage !== 'shard-3'), 2],
    ['sharded archive presented as unsharded', ['lens-correctness', 'lens-rules-tests', 'gap-audit'], 1],
  ]) {
    const evidence = reviewFixture(t, cwd, 'passed', 'HEAD', nativeHome, { material, strategy: 'lenses', shardCount: 3, stages });
    const metrics = JSON.parse(get(evidence, 'metrics.json'));
    put(evidence, 'metrics.json', { ...metrics, shard_count: count, shards: metrics.shards.slice(0, count) });
    const record = () => review('passed', evidence);
    await assert.rejects(record, UsageError, label);
  }
});

test('review recording enforces canonical decisions in single and parallel verification', async t => {
  const { cwd, send, nativeHome, review } = project(t);
  await send('UserPromptSubmit');
  put(cwd, 'app.mjs', lines(80, 'updated'));
  const material = reviewMaterialFixture(cwd, 'HEAD');
  const canonical = { id: 'fixture' };
  const duplicate = { id: 'duplicate' };
  const candidates = [canonical, duplicate, { id: 'SH2-1' }];
  const accept = (id, canonical_id = id) => ({ id, decision: 'accept', canonical_id });
  const reject = (id, canonical_id = '-') => ({ id, decision: 'reject', canonical_id });
  const valid = [accept(canonical.id), accept(duplicate.id, canonical.id)];
  const cases = [
    ['valid consolidation', valid, 0],
    ['rejected finding included', [reject(canonical.id), reject(duplicate.id)], 2],
    ['missing canonical self-accept', [reject(canonical.id), accept(duplicate.id, canonical.id)], 2],
    ['rejection references a canonical finding', [accept(canonical.id), reject(duplicate.id, canonical.id)], 2],
    ['invalid decision', [accept(canonical.id), { ...reject(duplicate.id), decision: 'skip' }], 2],
    ['invalid canonical reference type', [accept(canonical.id), reject(duplicate.id, null)], 2],
  ];
  for (const [label, decisions, status] of cases) {
    for (const verifyStages of [['verify'], ['verify-1', 'verify-2']]) {
      const stage = verifyStages[0];
      const evidence = reviewFixture(t, cwd, 'findings', 'HEAD', nativeHome, {
        material, strategy: 'lenses', shardCount: 2, candidates, findings: [canonical], verifyStages,
        verifyResponses: { [stage]: { accepted_findings: [canonical],
          decisions: stage === 'verify' ? [...decisions, reject('SH2-1')] : decisions } },
      });
      const record = () => review('findings', evidence);
      const context = label + ' (' + stage + ')';
      if (status === 0) assert.equal((await record()).outcome, 'findings', context);
      else await assert.rejects(record, UsageError, context);
    }
  }
});

test('sharded review recording rejects invalid shard and verification evidence', async t => {
  const { cwd, send, nativeHome, review } = project(t);
  await send('UserPromptSubmit');
  put(cwd, 'app.mjs', lines(80, 'updated'));
  const material = reviewMaterialFixture(cwd, 'HEAD');
  const discovery = ['shard-1', 'shard-2', 'gap-audit'];
  const cases = [
    { label: 'mismatched shard metadata', count: 3 },
    ...[0, -1, 1.5, '2'].map(count => ({ label: 'invalid shard count ' + count, count })),
    { label: 'missing shard stage', stages: [...discovery.slice(1), 'verify-1', 'verify-2'] },
    { label: 'missing sharded standard gap', stages: [...discovery.slice(0, -1), 'verify-1', 'verify-2'] },
    { label: 'missing sharded ultra gap', profile: 'ultra', stages: [...discovery.slice(0, -1), 'gap-seams', 'verify-1', 'verify-2'] },
    { label: 'ultra seam archive submitted as standard gap', archivedStages: { 'gap-audit': 'gap-seams' } },
    { label: 'wrong archived gap shard count', archivedShards: { 'gap-audit': 3 } },
    { label: 'wrong archived shard stage', archivedStages: { 'shard-2': 'shard-1' } },
    { label: 'wrong archived verifier shard count', archivedShards: { 'verify-2': 3 } },
    { label: 'extra verify-3', verifyStages: ['verify-1', 'verify-2', 'verify-3'] },
    { label: 'missing verify-2', verifyStages: ['verify-1'] },
    { label: 'missing candidate decision', verifyResponses: { 'verify-2': { accepted_findings: [], decisions: [] } } },
    { label: 'missing decisions array', verifyResponses: { 'verify-2': { accepted_findings: [] } } },
    { label: 'all decisions returned by one verifier', verifyResponses: {
      'verify-1': { accepted_findings: [{ id: 'fixture' }], decisions: [
        { id: 'fixture', decision: 'accept', canonical_id: 'fixture' },
        { id: 'SH2-1', decision: 'reject', canonical_id: '-' },
      ] },
      'verify-2': { accepted_findings: [], decisions: [] },
    } },
    { label: 'verifiers swapped candidate assignments', verifyResponses: {
      'verify-1': { accepted_findings: [], decisions: [{ id: 'SH2-1', decision: 'reject', canonical_id: '-' }] },
      'verify-2': { accepted_findings: [{ id: 'fixture' }], decisions: [{ id: 'fixture', decision: 'accept', canonical_id: 'fixture' }] },
    } },
    { label: 'finding borrows a self-accept from another verifier', verifyResponses: {
      'verify-1': { accepted_findings: [], decisions: [{ id: 'fixture', decision: 'accept', canonical_id: 'fixture' }] },
      'verify-2': { accepted_findings: [{ id: 'fixture' }], decisions: [{ id: 'SH2-1', decision: 'reject', canonical_id: '-' }] },
    } },
    { label: 'duplicate candidate decision', verifyResponses: {
      'verify-2': { accepted_findings: [], decisions: [{ id: 'fixture', decision: 'reject', canonical_id: '-' }, { id: 'SH2-1', decision: 'reject', canonical_id: '-' }] },
    } },
    { label: 'different combined findings', verifyResponses: {
      'verify-1': { accepted_findings: [{ id: 'fixture', title: 'Altered' }], decisions: [{ id: 'fixture', decision: 'accept', canonical_id: 'fixture' }] },
    } },
  ];
  for (const { label, count, ...options } of cases) {
    const evidence = reviewFixture(t, cwd, 'findings', 'HEAD', nativeHome, {
      material, strategy: 'lenses', shardCount: 2, candidates: [{ id: 'fixture' }, { id: 'SH2-1' }],
      verifyStages: ['verify-1', 'verify-2'], ...options,
    });
    if (count !== undefined) {
      const metrics = JSON.parse(get(evidence, 'metrics.json'));
      put(evidence, 'metrics.json', { ...metrics, shard_count: count });
    }
    const record = () => review('findings', evidence);
    await assert.rejects(record, UsageError, label);
  }
  assert.equal((await send('Delivery')).decision, 'block');
});

test('disabling the review gate does not disable the requirements decision before an edit', async t => {
  const { cwd } = project(t);
  put(cwd, '.geppetto/config.json', { ...config(), hooks: { reviewGate: { enabled: false } } });
  const context = { cwd, session_id: 'requirements', turn_id: 'one' };
  await handleEvent({ ...context, hook_event_name: 'UserPromptSubmit' });
  const result = await handleEvent({ ...context, hook_event_name: 'PreToolUse', tool_name: 'apply_patch',
    tool_input: { patch: '*** Begin Patch\n*** Delete File: app.mjs\n*** End Patch' } });
  assert.equal(result.hookSpecificOutput?.permissionDecision, 'deny');
});

test('tool and Stop diagnostic rows survive a broken turn state and bound repeated failures', async t => {
  const { cwd, send } = project(t); await send('UserPromptSubmit');
  put(cwd, turnStatePath(cwd, 'gate'), '{');
  for (const hook_event_name of ['PreToolUse', 'PostToolUse', 'Stop', 'PreToolUse']) {
    await send(hook_event_name, { tool_name: 'apply_patch', tool_input: {} });
  }
  const events = get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.filter(row => row.hook === 'completion' && row.status === 'error')
    .map(row => [row.phase, row.turnId, row.epoch]), [
    ['PreToolUse', 'one', null], ['PostToolUse', 'one', null], ['Stop', 'one', null],
  ]);
  const audit = await metricsAudit(cwd, { key: 'fixture', execute: () => ({ status: 1 }) });
  const coverage = audit.compliance.find(row => row.harness === 'codex');
  assert.equal(coverage.failedEvaluations, 3);
  assert.equal(coverage.unjoinedEvaluations, 3);
  assert.equal(coverage.eligibleStopTurns, 1);
});

test('SessionStart ignores a pre-existing dirty file restored to its original content', async t => {
  const { cwd, send } = project(t);
  put(cwd, 'app.mjs', lines(100));
  await send('SessionStart');
  put(cwd, 'app.mjs', lines(40));
  await send('UserPromptSubmit');
  put(cwd, 'app.mjs', lines(100));
  assert.deepEqual(await send('Delivery'), {});
  put(cwd, 'app.mjs', lines(140));
  assert.equal((await send('Delivery')).decision, 'block');
});

test('not-mine records a reason and exempts only the acknowledged diff', async t => {
  const { cwd, send } = project(t);
  await send('UserPromptSubmit');
  put(cwd, 'app.mjs', lines(100));
  assert.equal((await send('Delivery')).decision, 'block');
  const args = ['--record-review', '--base', 'HEAD', '--outcome', 'not-mine', '--session', 'gate', '--turn', 'one'];
  assert.equal(invoke('hook.mjs', args, { cwd }).status, 2);
  const record = invoke('hook.mjs', [...args, '--reason', 'The maintainer restored their editor changes.'], { cwd });
  assert.equal(record.status, 0, record.stderr);
  assert.equal(JSON.parse(record.stdout).outcome, 'not-mine');
  assert.deepEqual(await send('Delivery'), {});
  put(cwd, 'app.mjs', lines(140));
  assert.equal((await send('Delivery')).decision, 'block');
});

test('records a review for thousands of staged and unstaged long paths', async t => {
  const { cwd, send } = project(t);
  await send('UserPromptSubmit');
  const names = Array.from({ length: 2200 }, (_, index) =>
    `source/${index.toString().padStart(4, '0')} ${'long-filename-'.repeat(7)}[é].mjs`);
  mkdirSync(resolve(cwd, 'source'));
  for (const name of names) writeFileSync(resolve(cwd, name), 'staged\n');
  assert.equal(git(cwd, ['add', 'source']).status, 0);
  put(cwd, names[0], 'worktree\n');
  put(cwd, 'docs/ignored.md', 'excluded staged file\n');
  assert.equal(git(cwd, ['add', 'docs']).status, 0);

  const args = ['--record-review', '--base', 'HEAD', '--outcome', 'not-mine', '--session', 'gate', '--turn', 'one',
    '--reason', 'The maintainer reorganized this checkout.'];
  const record = invoke('hook.mjs', args, { cwd });
  assert.equal(record.status, 0, record.stderr);
  assert.equal(JSON.parse(record.stdout).outcome, 'not-mine');
  put(cwd, 'docs/ignored.md', 'excluded edit after recording\n');
  assert.deepEqual(await send('Delivery'), {});
  put(cwd, names.at(-1), 'changed since recording\n');
  assert.equal((await send('Delivery')).decision, 'block');
});

test('scoped patch fingerprints retain Git formatting and existing attributes', async t => {
  const { cwd, send, nativeHome } = project(t);
  const name = 'café [raw].mjs';
  put(nativeHome, 'attributes', '*.mjs -diff');
  for (const [option, value] of [['core.attributesFile', resolve(nativeHome, 'attributes')], ['core.quotePath', 'false'],
    ['color.ui', 'always'], ['diff.noprefix', 'true']]) assert.equal(git(cwd, ['config', option, value]).status, 0);
  await send('UserPromptSubmit');
  put(cwd, name, lines(40, 'staged'));
  put(cwd, 'docs/ignored.md', 'excluded staged file\n');
  assert.equal(git(cwd, ['add', '.']).status, 0);
  put(cwd, name, lines(40, 'changed'));

  const legacyPatch = args => {
    const result = git(cwd, ['--literal-pathspecs', 'diff', '--binary', '--no-ext-diff', '--no-textconv',
      '--no-renames', '--relative', ...args, '--', name], { encoding: 'buffer' });
    assert.equal(result.status, 0);
    return result.stdout;
  };
  const indexHash = createHash('sha256').update(legacyPatch(['--cached', 'HEAD'])).digest('hex');
  const expected = createHash('sha256').update(legacyPatch(['HEAD'])).update(`index\0${indexHash}\n`).digest('hex');
  const record = await recordReview(cwd, 'HEAD', 'not-mine', {
    session: 'gate', turn: 'one', reason: 'The maintainer prepared these changes externally.',
  });
  assert.equal(record.hash, expected);
  assert.deepEqual(await send('Delivery'), {});
  put(cwd, name, lines(40, 'changed after recording'));
  assert.equal((await send('Delivery')).decision, 'block');
});

test('an attributed deletion counts even if the same file was absent at SessionStart', async t => {
  const { cwd, send } = project(t);
  rmSync(resolve(cwd, 'app.mjs'));
  await send('SessionStart');
  put(cwd, 'app.mjs', lines(40));
  await send('UserPromptSubmit');
  const file = process.platform === 'win32' ? 'APP.MJS' : 'app.mjs';
  const edit = { tool_name: 'apply_patch', tool_input: { patch: `*** Begin Patch\n*** Delete File: ${file}\n*** End Patch` } };
  assert.deepEqual(await send('PreToolUse', edit), {});
  rmSync(resolve(cwd, 'app.mjs'));
  await send('PostToolUse', edit);
  assert.equal((await send('Delivery')).decision, 'block');
  const rows = get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse);
  assert.equal(rows.findLast(row => row.hook === 'reviewGate').lines, 40);
});

for (const source of ['untracked binary', 'staged content of a deleted file']) {
  test(`not-mine expires on ${source} even when line counts stay the same`, async t => {
    const { cwd, send } = project(t);
    await send('UserPromptSubmit');
    const app = resolve(cwd, 'app.mjs'), binary = resolve(cwd, 'data.bin');
    rmSync(app);
    writeFileSync(binary, Buffer.from([0, 1]));
    const args = ['--record-review', '--base', 'HEAD', '--outcome', 'not-mine', '--session', 'gate', '--turn', 'one',
      '--reason', 'These pending edits were made in the maintainer editor.'];
    const record = invoke('hook.mjs', args, { cwd });
    assert.equal(record.status, 0, record.stderr);
    assert.deepEqual(await send('Delivery'), {});
    if (source === 'untracked binary') writeFileSync(binary, Buffer.from([0, 2]));
    else {
      put(cwd, 'app.mjs', lines(40, 'staged'));
      assert.equal(git(cwd, ['add', 'app.mjs']).status, 0);
      rmSync(app);
    }
    assert.equal((await send('Delivery')).decision, 'block', source);
  });
}
