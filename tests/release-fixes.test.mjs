import { projectDataPath } from '../skills/geppetto-adopt/scripts/project-records.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, symlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fixture, put, get, git, invoke, config, repo, reviewFixture } from './helpers.mjs';
import { handleEvent, recordReview, recordTurn } from '../skills/geppetto-adopt/scripts/hook.mjs';



test('a linked plugin runs its CLI and the version gate still reports invalid PR events', t => {
  const cwd = fixture(t), alias = resolve(cwd, 'linked plugin');
  symlinkSync(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  put(cwd, 'AGENTS.md', '# Project\n');
  const gate = invoke(resolve(alias, 'skills/geppetto-adopt/scripts/gate-agents.mjs'), [], { cwd });
  assert.equal(gate.status, 0, gate.stderr);
  assert.match(gate.stdout, /Agents OK/);
  put(cwd, 'event.json', {});
  const version = invoke(resolve(alias, 'scripts/check-version-decision.mjs'), [], {
    cwd, env: { GITHUB_EVENT_PATH: resolve(cwd, 'event.json') },
  });
  assert.equal(version.status, 1);
  assert.match(version.stderr, /Not a pull_request event/);
});

const decision = { requirements: { changes: false }, feedback: { applies: false }, frustration: { applies: false } };
const jsonl = rows => rows.map(row => JSON.stringify(row) + '\n').join('');
const user = text => ({ type: 'user', message: { content: text } });
function project(t) {
  const root = fixture(t);
  for (const args of [['init', '-q'], ['config', 'user.name', 'Fixture'], ['config', 'user.email', 'fixture@example.invalid']]) assert.equal(git(root, args).status, 0);
  put(root, 'app.mjs', 'export const initial = 0;\n');
  put(root, '.geppetto/config.json', { ...config(), hooks: { learnNudge: { enabled: false }, signalLearning: { enabled: false } } });
  assert.equal(git(root, ['add', '.']).status, 0); assert.equal(git(root, ['commit', '-qm', 'baseline']).status, 0);
  return root;
}
test('bad Stop configuration closes every delivery and logs its redacted error once per turn', async t => {
  for (const policy of [{ threshold: 0 }, { docGlobs: [42] }]) {
    const root = project(t);
    put(root, '.geppetto/config.json', { ...config(), hooks: { reviewGate: policy } });
    for (const stop_hook_active of [false, true, true, false]) {
      const result = invoke('hook.mjs', [], { cwd: root, input: JSON.stringify({ cwd: root, session_id: 'errors', turn_id: 'one', hook_event_name: 'Stop', stop_hook_active }) });
      assert.equal(result.status, 0, result.stderr); assert.deepEqual(JSON.parse(result.stdout), {});
    }
    const events = get(root, projectDataPath(root, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse);
    const completion = events.filter(event => event.hook === 'completion');
    assert.equal(completion.length, 1); assert.match(completion[0].error, /Invalid hooks.reviewGate/); assert.equal(completion[0].status, 'error');
    const manual = invoke('hook.mjs', ['--record-turn', '{}', '--session', 'errors', '--turn', 'one'], { cwd: root }); assert.equal(manual.status, 2);
  }
});

test('learning configuration errors fail open and Stop never blocks', async t => {
  const root = project(t), event = { cwd: root, session_id: 'learning-error', turn_id: 'one' };
  await handleEvent({ ...event, hook_event_name: 'UserPromptSubmit' });
  assert.equal(invoke('hook.mjs', ['--record-turn', JSON.stringify(decision), '--session', event.session_id, '--turn', event.turn_id], { cwd: root }).status, 0);
  put(root, '.geppetto/config.json', { ...config(), hooks: { learnNudge: { minToolCalls: 0 } } });
  assert.deepEqual(await handleEvent({ ...event, hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {} }), {});
  for (const stop_hook_active of [false, true]) assert.deepEqual(await handleEvent({ ...event, hook_event_name: 'Stop', stop_hook_active }), {});
});

test('fresh clone updates an exactly generated workflow pin but preserves user edits', t => {
  const root = fixture(t), home = fixture(t), oldPin = '4c90aa323d65024e730382ac157df7a3cf62fae7', newPin = '6d65ec218a797c05c82c3fa5a34124f8c7f2beea';
  const install = (cwd, pin, extra = []) => invoke('install.mjs', ['--target', 'codex', '--project', cwd, '--plugin-hooks', '--gate-sha', pin, ...extra], { cwd, home });
  assert.equal(install(root, oldPin, ['--begin']).status, 0);
  for (const args of [['config', 'user.name', 'Fixture'], ['config', 'user.email', 'fixture@example.invalid']]) assert.equal(git(root, args).status, 0);
  let result = install(root, oldPin); assert.equal(result.status, 0, result.stderr);
  result = install(root, oldPin, ['--commit']); assert.equal(result.status, 0, result.stderr);
  const clone = resolve(fixture(t), 'clone'); assert.equal(git(root, ['clone', '-q', root, clone]).status, 0);
  const workflow = '.github/workflows/pr-gate.yml'; put(clone, workflow, get(clone, workflow).replace(/\r?\n/g, '\r\n'));
  result = install(clone, newPin); assert.equal(result.status, 0, result.stderr); assert.match(get(clone, workflow), new RegExp(newPin));
  const edited = resolve(fixture(t), 'edited'); assert.equal(git(root, ['clone', '-q', root, edited]).status, 0);
  const changed = get(edited, workflow) + '\n# User-owned customization\n'; put(edited, workflow, changed);
  result = install(edited, newPin); assert.equal(result.status, 1); assert.match(result.stderr, /not owned/); assert.equal(get(edited, workflow), changed);
});

test('tracked diffs over one MiB remain gated, recordable and invalidated by further source edits', async t => {
  const root = project(t), nativeHome = fixture(t), event = { cwd: root, session_id: 'large', turn_id: 'one' };
  await handleEvent({ ...event, hook_event_name: 'UserPromptSubmit' }, { codexHome: nativeHome });
  await recordTurn(root, event.session_id, event.turn_id, decision);
  const source = Array.from({ length: 40000 }, (_, i) => `export const syntheticValue${i} = ${i};\n`).join(''); put(root, 'app.mjs', source);
  const bytes = git(root, ['diff', '--binary', 'HEAD'], { maxBuffer: 8 * 1024 * 1024 }).stdout; assert.ok(Buffer.byteLength(bytes) > 1024 * 1024);
  const stop = () => handleEvent({ ...event, hook_event_name: 'Stop', review_checkpoint: 'delivery' }, { codexHome: nativeHome });
  const record = () => recordReview(root, 'HEAD', 'passed', {
    session: event.session_id, turn: event.turn_id, codexHome: nativeHome,
    evidence: reviewFixture(t, root, 'passed', 'HEAD', nativeHome),
  });
  assert.equal((await stop()).decision, 'block');
  const { hash } = await record();
  assert.equal(hash, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(await stop(), {});
  assert.equal(JSON.parse(get(root, projectDataPath(root, 'turns.jsonl'))).review.status, 'reviewed');
  put(root, 'app.mjs', source + 'export const changed = true;\n');
  assert.notEqual((await record()).hash, hash);
});

test('SessionStart supplies a resolved command and minimal schema once, so an ordinary first turn closes without a block', async t => {
  const root = project(t), event = { cwd: root, session_id: 'startup' };
  const plugin = JSON.parse(get(repo, 'hooks/hooks.json')), command = plugin.hooks.SessionStart[0].hooks[0].command.replace('${CLAUDE_PLUGIN_ROOT}', repo);
  const script = command.match(/^node "([^"]+)"$/)?.[1]; assert.ok(script);
  const start = () => invoke(script, [], { cwd: root, input: JSON.stringify({ ...event, hook_event_name: 'SessionStart' }) });
  const result = start(); assert.equal(result.status, 0, result.stderr);
  const text = JSON.parse(result.stdout).hookSpecificOutput?.additionalContext; assert.ok(text);
  assert.match(text, /plugin cache.*external repository.*blocked.*path.*key.*reason/i);
  assert.match(text, /--record-turn/); assert.match(text, /requirements.*changes.*feedback.*applies.*frustration.*applies/);
  assert.match(text, /what[\s\S]*on.*action[\s\S]*cause.*prevention/); assert.match(text, /startup/);
  assert.doesNotMatch(JSON.stringify(JSON.parse(start().stdout)), /--record-turn/);
  assert.deepEqual(await handleEvent({ ...event, hook_event_name: 'UserPromptSubmit' }), {});
  const recordScript = text.match(/node "([^"]+hook\.mjs)"/)?.[1]; assert.equal(resolve(recordScript), resolve(repo, 'skills/geppetto-adopt/scripts/hook.mjs'));
  const recorded = invoke(recordScript, ['--record-turn', JSON.stringify(decision), '--session', event.session_id], { cwd: root }); assert.equal(recorded.status, 0, recorded.stderr);
  assert.deepEqual(await handleEvent({ ...event, hook_event_name: 'Stop' }), {});
  const events = get(root, projectDataPath(root, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse); assert.equal(events.filter(row => row.status === 'block').length, 0);
  assert.equal(JSON.parse(get(root, projectDataPath(root, 'turns.jsonl'))).sessionId, event.session_id);
});

test('SessionStart keeps the turn command scoped to repositories where the completion gate can record a turn', async t => {
  const root = fixture(t), home = fixture(t);
  put(root, '.geppetto/config.json', { ...config(), memory: { choice: 'none' } });
  assert.deepEqual(await handleEvent({ cwd: root, session_id: 'no-head', hook_event_name: 'SessionStart' }, { home }), {});
});

test('SessionStart and recordTurn leave non-Geppetto repositories quiet and untouched', async t => {
  const root = fixture(t), home = fixture(t);
  for (const args of [['init', '-q'], ['config', 'user.name', 'Fixture'], ['config', 'user.email', 'fixture@example.invalid']]) assert.equal(git(root, args).status, 0);
  put(root, 'index.html', '<h1>Site</h1>\n');
  assert.equal(git(root, ['add', '.']).status, 0); assert.equal(git(root, ['commit', '-qm', 'baseline']).status, 0);
  const start = await handleEvent({ cwd: root, session_id: 'unadopted', hook_event_name: 'SessionStart' }, { home });
  assert.doesNotMatch(start.hookSpecificOutput?.additionalContext ?? '', /--record-turn/);
  assert.equal(existsSync(resolve(root, '.geppetto')), false);
  assert.equal(git(root, ['status', '--porcelain']).stdout, '');
  await assert.rejects(() => recordTurn(root, 'unadopted', undefined, decision), /not adopted/i);
  assert.equal(existsSync(resolve(root, '.geppetto')), false);
  put(root, '.geppetto/config.json', config());
  assert.deepEqual(await handleEvent({ cwd: root, session_id: 'unadopted', hook_event_name: 'Stop' }, { home }), {});
  const eventsPath = projectDataPath(root, 'hook-events.jsonl');
  const metricErrors = existsSync(eventsPath) ? get(root, eventsPath).trim().split('\n').filter(Boolean).map(JSON.parse).filter(row => row.hook === 'metrics' && row.error) : [];
  assert.deepEqual(metricErrors, []);
});

test('recordTurn distinguishes missing session state from turn mismatches and preserves Hermes state', async t => {
  const root = project(t);
  await assert.rejects(() => recordTurn(root, 'missing-session', undefined, decision), /No active session state/i);
  await handleEvent({ cwd: root, session_id: 'active-session', turn_id: 'turn-1', hook_event_name: 'UserPromptSubmit' });
  await assert.rejects(() => recordTurn(root, 'active-session', 'turn-wrong', decision), /Turn mismatch.*does not match the active session turn/i);
  const hermesRoot = fixture(t);
  await handleEvent({ cwd: hermesRoot, session_id: 'hermes-s', turn_id: 'hermes-t1', hook_event_name: 'UserPromptSubmit' }, { harness: 'hermes' });
  assert.deepEqual(await recordTurn(hermesRoot, 'hermes-s', 'hermes-t1', decision), decision);
});
