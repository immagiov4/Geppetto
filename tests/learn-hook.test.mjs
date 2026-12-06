import { projectDataPath } from '../skills/geppetto-adopt/scripts/project-records.mjs';
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fixture, put, get, git, config, invoke } from './helpers.mjs';
import { handleEvent } from '../skills/geppetto-adopt/scripts/hook.mjs';

before(t => {
  const home = fixture(t);
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
});

test('long turns share one reminder for an unchanged key set and Stop stays silent', async t => {
  const cwd = fixture(t); git(cwd, ['init', '-q']);
  put(cwd, '.geppetto/config.json', { ...config(), hooks: {
    learnNudge: { enabled: true, benchmark: null, minToolCalls: 2, minDurationMs: 1000 },
    signalLearning: { minSessions: 1 },
  } });
  const send = (name, session, now, extra = {}) => handleEvent({ hook_event_name: name, session_id: session, cwd, tool_name: 'Read', tool_input: { path: 'notes' }, ...extra }, { now: () => now });
  await send('UserPromptSubmit', 'first', 0); await send('PreToolUse', 'first', 100);
  assert.deepEqual(await send('PostToolUse', 'first', 200), {});
  assert.deepEqual(await send('Stop', 'first', 200), {});
  await send('UserPromptSubmit', 'first', 300); await send('PreToolUse', 'first', 400);
  assert.deepEqual(await send('PostToolUse', 'first', 500), {});
  assert.deepEqual(await send('Stop', 'first', 500), {}, 'short turns do not accumulate into a long turn');
  await send('PreToolUse', 'first', 600); const nudge = await send('PostToolUse', 'first', 700);
  assert.deepEqual(Object.keys(nudge), ['hookSpecificOutput']);
  assert.equal(nudge.hookSpecificOutput.hookEventName, 'PostToolUse');
  for (const field of ['outcome', 'path', 'reason', 'key']) {
    assert.ok(nudge.hookSpecificOutput.additionalContext.includes('learning.' + field));
  }
  assert.match(nudge.hookSpecificOutput.additionalContext, /Open keys:.*signal\.mjs/);
  assert.match(nudge.hookSpecificOutput.additionalContext, /Use \$geppetto-learn/);
  assert.match(nudge.hookSpecificOutput.additionalContext, /record once per session/);
  assert.match(nudge.hookSpecificOutput.additionalContext, /configured order: security > verification > workflow > efficiency > communication > behavior/);
  assert.deepEqual(await send('PostToolUse', 'first', 750), {}, 'only duplicate reminders in this turn are suppressed');
  assert.deepEqual(await send('Stop', 'first', 800), {});
  await send('UserPromptSubmit', 'first', 900); await send('PreToolUse', 'first', 1000); await send('PreToolUse', 'first', 1100);
  assert.deepEqual(await send('PostToolUse', 'first', 1200), {}, 'a later long turn with the same keys stays silent');
  assert.deepEqual(await send('Stop', 'first', 1200), {});
  await send('UserPromptSubmit', 'second', 0); await send('PreToolUse', 'second', 5000);
  assert.deepEqual(await send('PostToolUse', 'second', 5500, { stop_hook_active: true }), {});
  assert.deepEqual(await send('Stop', 'second', 5500), {}, 'wall time starts at the first call');
  assert.ok((await send('PostToolUse', 'second', 6000)).hookSpecificOutput.additionalContext, 'one long command qualifies when it finishes');
  assert.deepEqual(await send('Stop', 'second', 7000), {});

  const signal = invoke('signal.mjs', ['Check the saved result', '--key', 'new-fixture-signal', '--session', 'fixture-source',
    '--category', 'workflow'], { cwd });
  assert.equal(signal.status, 0, signal.stderr);
  await send('UserPromptSubmit', 'first', 1300);
  await send('PreToolUse', 'first', 1400);
  await send('PreToolUse', 'first', 1500);
  const renewed = await send('PostToolUse', 'first', 1600);
  assert.match(renewed.hookSpecificOutput?.additionalContext ?? '', /Open keys: \["new-fixture-signal"\]/);
  assert.deepEqual(await send('Stop', 'first', 1700), {});
  const logs = get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse);
  const nudges = logs.filter(row => row.hook === 'learnNudge');
  assert.deepEqual(nudges.map(row => [row.toolCalls, row.elapsedMs]), [[2, 300], [1, 1000], [2, 200]]);
  assert.notEqual(nudges[0].session, nudges[1].session);
  assert.equal(nudges[0].session, nudges[2].session);
  assert.equal(nudges[0].hook, 'learnNudge'); assert.equal(nudges[0].modelCalls, 0); assert.equal(nudges[0].costUsd, 0);
  assert.equal(nudges[0].event, 'PostToolUse');
  assert.equal(git(cwd, ['check-ignore', '.geppetto/hook-events.jsonl']).status, 0);
});

test('native turn IDs share the cap without prompt events and old session markers do not suppress the first reminder', async t => {
  const cwd = fixture(t); put(cwd, '.geppetto/config.json', { ...config(), hooks: { learnNudge: { minToolCalls: 1 } } });
  const session_id = 'legacy'; const sessionHash = createHash('sha256').update(session_id).digest('hex');
  put(cwd, `.geppetto/hook-state/${sessionHash}/fired`, '');
  for (const turn_id of ['first', 'second']) {
    const event = { cwd, session_id, turn_id, tool_use_id: `call-${turn_id}`, tool_name: 'Read', tool_input: {} };
    await handleEvent({ ...event, hook_event_name: 'PreToolUse' });
    const result = await handleEvent({ ...event, hook_event_name: 'PostToolUse' });
    assert.equal(Boolean(result.hookSpecificOutput?.additionalContext), turn_id === 'first');
    assert.deepEqual(await handleEvent({ ...event, hook_event_name: 'PostToolUse' }), {});
  }
  assert.deepEqual(get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(line => JSON.parse(line).turn), ['first']);
});

test('learning defaults remain enabled and parallel tool completions deliver only one internal reminder', async t => {
  const cwd = fixture(t); put(cwd, '.geppetto/config.json', config());
  const send = (name, extra = {}) => handleEvent({ hook_event_name: name, session_id: 'parallel', cwd, tool_name: 'Read', tool_input: {}, ...extra }, { now: () => 0 });
  await send('PreToolUse');
  const posts = await Promise.all([handleEvent({ hook_event_name: 'PostToolUse', session_id: 'parallel', cwd }, { now: () => 300000 }), handleEvent({ hook_event_name: 'PostToolUse', session_id: 'parallel', cwd }, { now: () => 300000 })]);
  assert.equal(posts.filter(r => r.hookSpecificOutput?.additionalContext).length, 1);
  const disabled = fixture(t); put(disabled, '.geppetto/config.json', { ...config(), hooks: { learnNudge: { enabled: false, benchmark: null } } });
  assert.deepEqual(await handleEvent({ hook_event_name: 'PreToolUse', session_id: 'off', cwd: disabled, tool_name: 'Read', tool_input: {} }), {});
  assert.deepEqual(await handleEvent({ hook_event_name: 'PostToolUse', session_id: 'off', cwd: disabled }), {});
  assert.equal(existsSync(resolve(disabled, '.geppetto/hook-state')), false);
});

test('a failed event log preserves the opportunity to deliver and measure the reminder on retry', async t => {
  const diagnostic = t.mock.method(console, 'error', () => {});
  const cwd = fixture(t); put(cwd, '.geppetto/config.json', { ...config(), hooks: { learnNudge: { enabled: true, benchmark: null, minToolCalls: 1, minDurationMs: 1000 } } });
  const event = { cwd, session_id: 'log-recovery', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} };
  await handleEvent(event); const log = projectDataPath(cwd, 'hook-events.jsonl'); mkdirSync(log);
  assert.deepEqual(await handleEvent({ ...event, hook_event_name: 'PostToolUse' }), {});
  assert.equal(diagnostic.mock.callCount(), 1); assert.match(diagnostic.mock.calls[0].arguments[0], /PostToolUse diagnostic/);
  rmdirSync(log);
  assert.ok((await handleEvent({ ...event, hook_event_name: 'PostToolUse' })).hookSpecificOutput.additionalContext);
  assert.equal(JSON.parse(get(cwd, projectDataPath(cwd, 'hook-events.jsonl'))).hook, 'learnNudge');
});

test('internal learning preserves PR feedback', async t => {
  const cwd = fixture(t); put(cwd, '.geppetto/config.json', { ...config(), hooks: { learnNudge: { minToolCalls: 1 } } });
  const event = { cwd, session_id: 'policy', hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: '.geppetto/authorizations' } };
  const pr = { ...event, tool_name: 'Bash', tool_input: { command: 'gh pr create --fill' } };
  assert.match((await handleEvent(pr)).hookSpecificOutput.additionalContext, /provide --body-file/);
  const post = await handleEvent({ ...pr, hook_event_name: 'PostToolUse' });
  assert.equal(post.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(post.hookSpecificOutput.additionalContext, /signal\.mjs/);
  assert.deepEqual(await handleEvent({ ...pr, hook_event_name: 'Stop' }), {});
});

test('learning children and tool-free completions create no reminder or hook state', async t => {
  const cwd = fixture(t); put(cwd, '.geppetto/config.json', config());
  for (const name of ['PreToolUse', 'PostToolUse', 'Stop']) {
    const event = { cwd, session_id: 'child', hook_event_name: name, tool_name: 'Read', tool_input: {} };
    const result = invoke('hook.mjs', [], { cwd, input: JSON.stringify(event), env: { GEPPETTO_LEARNING_CHILD: '1' } });
    assert.equal(result.status, 0, result.stderr); assert.deepEqual(JSON.parse(result.stdout), {});
  }
  assert.deepEqual(await handleEvent({ cwd, session_id: 'no-tools', hook_event_name: 'Stop' }), {});
  assert.equal(existsSync(resolve(cwd, '.geppetto/hook-state')), false);
});

test('Stop never carries the reminder; the next tool result does', async t => {
  const cwd = fixture(t); put(cwd, '.geppetto/config.json', { ...config(), hooks: { learnNudge: { minToolCalls: 1 } } });
  const event = { cwd, session_id: 'stop-fallback', tool_name: 'Read', tool_input: {} };
  await handleEvent({ ...event, hook_event_name: 'PreToolUse' });
  assert.deepEqual(await handleEvent({ ...event, hook_event_name: 'Stop' }), {});
  const result = await handleEvent({ ...event, hook_event_name: 'PostToolUse' });
  assert.equal(result.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(result.hookSpecificOutput.additionalContext, /\$geppetto-learn/);
});

test('plugin reminder signal command runs from a project with no vendored scripts', async t => {
  const cwd = fixture(t);
  put(cwd, '.geppetto/config.json', { ...config(), hooks: { learnNudge: { minToolCalls: 1 } } });
  const event = { cwd, session_id: 'plugin-signal', tool_name: 'Read', tool_input: {} };
  await handleEvent({ ...event, hook_event_name: 'PreToolUse' });
  const context = (await handleEvent({ ...event, hook_event_name: 'PostToolUse' })).hookSpecificOutput.additionalContext;
  const script = context.match(/node "([^"]+signal\.mjs)"/)?.[1]; assert.ok(script, context);
  const result = invoke(script, ['Use the existing owner', '--category', 'workflow', '--key', 'existing-owner', '--session', 'plugin-signal'], { cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(get(cwd, projectDataPath(cwd, 'signals.jsonl'))).text, 'Use the existing owner');
  assert.equal(existsSync(resolve(cwd, '.geppetto/bin')), false);
});


test('a child prompt does not discard the parent learning activity before its threshold', async t => {
  const cwd=fixture(t);put(cwd,'.geppetto/config.json',{...config(),hooks:{learnNudge:{enabled:true,minToolCalls:3,minDurationMs:1000}}});
  const send=(kind,turn,id)=>handleEvent({cwd,session_id:'alternating',turn_id:turn,hook_event_name:kind,tool_name:'Read',tool_input:{},tool_use_id:id},{now:()=>1});
  await send('UserPromptSubmit','parent','p');
  for(const id of ['one','two']){await send('PreToolUse','parent',id);assert.deepEqual(await send('PostToolUse','parent',id),{});}
  await send('UserPromptSubmit','child','c');await send('PreToolUse','child','child-one');assert.deepEqual(await send('PostToolUse','child','child-one'),{});
  await send('PreToolUse','parent','three');assert.match((await send('PostToolUse','parent','three')).hookSpecificOutput?.additionalContext??'',/geppetto-learn/);
  assert.deepEqual(await send('Stop','parent','stop'),{});
});
import { recordTurn } from '../skills/geppetto-adopt/scripts/hook.mjs';
import { appendFile } from 'node:fs/promises';

const userMessage = text => JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text }] } }) + '\n';
const noFeedback = { requirements: { changes: false }, feedback: { applies: false }, frustration: { applies: false } };
const positiveFeedback = { ...noFeedback, feedback: { applies: true, on: 'A draft was lost.', action: 'Preserve the latest draft.' } };
const correction = { ...positiveFeedback, userCorrection: true };
const positiveFrustration = { ...noFeedback, frustration: { applies: true, cause: 'Repeated loss of a draft.', prevention: 'Preserve the latest draft.' } };

async function decisionFixture(t, learnNudge = {}, { cwd, session = 'decision' } = {}) {
  if (!cwd) {
    cwd = fixture(t);
    for (const args of [['init', '-q'], ['config', 'user.name', 'Fixture'], ['config', 'user.email', 'fixture@example.invalid']]) git(cwd, args);
    put(cwd, '.geppetto/config.json', { ...config(), hooks: { learnNudge, signalLearning: { enabled: false } } });
    git(cwd, ['add', '.']); git(cwd, ['commit', '-qm', 'Baseline']);
  }
  const transcript = resolve(fixture(t), 'synthetic.jsonl'); put(cwd, transcript, userMessage('Initial request'));
  const event = { cwd, session_id: session, turn_id: 'parent', transcript_path: transcript, tool_name: 'Read', tool_input: {}, tool_use_id: 'call' };
  const send = (kind, extra = {}) => handleEvent({ ...event, ...extra, hook_event_name: kind }, { now: () => 100 });
  await send('UserPromptSubmit');
  return { cwd, transcript, event, send };
}

test('current feedback and frustration trigger one reminder on tool completion, not Stop', async t => {
  let sharedProject;
  for (const [index, value] of [positiveFeedback, positiveFrustration].entries()) {
    const { cwd, event, send } = await decisionFixture(t, {}, { cwd: sharedProject, session: 'positive-' + index });
    sharedProject = cwd;
    await recordTurn(cwd, event.session_id, event.turn_id, value);
    await send('PreToolUse');
    assert.match((await send('PostToolUse')).hookSpecificOutput?.additionalContext ?? '', /\$geppetto-learn/, `positive decision ${index}`);
    assert.deepEqual(await send('PostToolUse'), {}); if (value.frustration.applies) await recordTurn(cwd, event.session_id, event.turn_id, { learning: { outcome: 'one-off', reason: 'This fixture checks reminder delivery only.' } }); assert.deepEqual(await send('Stop'), {});
  }
  const { cwd, event, send } = await decisionFixture(t, {}, { cwd: sharedProject });
  await recordTurn(cwd, event.session_id, event.turn_id, correction);
  assert.deepEqual(await send('Stop'), {}, 'tool-free Stop remains silent');
  await send('PreToolUse'); assert.deepEqual(await send('Stop'), {});
});

test('ordinary, stale and foreign decisions stay silent; new prompt may remind again', async t => {
  const { cwd, transcript, event, send } = await decisionFixture(t);
  await recordTurn(cwd, event.session_id, event.turn_id, noFeedback); await send('PreToolUse'); assert.deepEqual(await send('PostToolUse'), {});
  await appendFile(transcript, userMessage('Correction one')); await send('PreToolUse');
  await recordTurn(cwd, event.session_id, event.turn_id, positiveFeedback);
  assert.match((await send('PostToolUse')).hookSpecificOutput?.additionalContext ?? '', /\$geppetto-learn/);
  await appendFile(transcript, userMessage('Correction two')); await send('PreToolUse');
  assert.deepEqual(await send('PostToolUse'), {}, 'old positive decision does not qualify new epoch');
  await recordTurn(cwd, event.session_id, event.turn_id, noFeedback); assert.deepEqual(await send('PostToolUse'), {});
  await appendFile(transcript, userMessage('Correction three')); await send('PreToolUse');
  await recordTurn(cwd, event.session_id, event.turn_id, positiveFeedback);
  assert.deepEqual(await send('PostToolUse'), {}, 'feedback alone does not lift the session cap');
  await recordTurn(cwd, event.session_id, event.turn_id, correction);
  assert.match((await send('PostToolUse')).hookSpecificOutput?.additionalContext ?? '', /\$geppetto-learn/);
  const child = { turn_id: 'child' }; await send('UserPromptSubmit', child);
  await recordTurn(cwd, event.session_id, 'child', noFeedback); await send('PreToolUse', child);
  assert.deepEqual(await send('PostToolUse', child), {}, 'parent decision cannot qualify child');
  await recordTurn(cwd, event.session_id, 'child', positiveFrustration);
  assert.match((await send('PostToolUse', child)).hookSpecificOutput?.additionalContext ?? '', /\$geppetto-learn/);
  assert.deepEqual(await send('PostToolUse'), {}, 'returning parent keeps its own fired marker');
});

test('disabled and learning-child turns do not inject feedback reminders', async t => {
  const { cwd, event, send } = await decisionFixture(t, { enabled: false });
  await recordTurn(cwd, event.session_id, event.turn_id, positiveFeedback); await send('PreToolUse'); assert.deepEqual(await send('PostToolUse'), {});
  const child = await decisionFixture(t); await recordTurn(child.cwd, child.event.session_id, child.event.turn_id, positiveFeedback);
  const before = process.env.GEPPETTO_LEARNING_CHILD; process.env.GEPPETTO_LEARNING_CHILD = '1';
  try { await child.send('PreToolUse'); assert.deepEqual(await child.send('PostToolUse'), {}); }
  finally { if (before === undefined) delete process.env.GEPPETTO_LEARNING_CHILD; else process.env.GEPPETTO_LEARNING_CHILD = before; }
});

test('learning message identity stays current with review or turn checks disabled', async t => {
  for (const mode of ['review-disabled', 'checks-disabled']) {
    const { cwd, transcript, event, send } = await decisionFixture(t);
    await recordTurn(cwd, event.session_id, event.turn_id, positiveFeedback);
    const settings = JSON.parse(get(cwd, '.geppetto/config.json'));
    if (mode === 'review-disabled') settings.hooks.reviewGate = { enabled: false };
    else settings.turnChecks = [];
    put(cwd, '.geppetto/config.json', settings);
    assert.deepEqual(await send('Stop'), {});
    await appendFile(transcript, userMessage('An ordinary next request'));
    await send('PreToolUse');
    assert.deepEqual(await send('PostToolUse'), {}, `${mode}: previous feedback cannot qualify a new message`);
    if (mode === 'review-disabled') {
      await recordTurn(cwd, event.session_id, event.turn_id, positiveFeedback);
      assert.match((await send('PostToolUse')).hookSpecificOutput?.additionalContext ?? '', /\$geppetto-learn/);
      assert.deepEqual(await send('PostToolUse'), {});
      await appendFile(transcript, userMessage('Another ordinary request'));
      await send('PreToolUse');
      assert.deepEqual(await send('PostToolUse'), {});
    }
  }
});

test('an unreadable current message cannot reuse old feedback with review disabled', async t => {
  const { cwd, transcript, event, send } = await decisionFixture(t);
  await recordTurn(cwd, event.session_id, event.turn_id, positiveFeedback);
  const settings = JSON.parse(get(cwd, '.geppetto/config.json'));
  settings.hooks.reviewGate = { enabled: false }; put(cwd, '.geppetto/config.json', settings);
  await appendFile(transcript, 'invalid complete record\n');
  await send('PreToolUse'); assert.deepEqual(await send('PostToolUse'), {});
  const recovered = resolve(fixture(t), 'recovered.jsonl');
  put(cwd, recovered, userMessage('A readable correction after recovery'));
  await send('PreToolUse', { transcript_path: recovered });
  await recordTurn(cwd, event.session_id, event.turn_id, positiveFeedback);
  assert.match((await send('PostToolUse', { transcript_path: recovered })).hookSpecificOutput?.additionalContext ?? '', /\$geppetto-learn/);
});
