import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, existsSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { fixture, put, get, git, invoke, config, scripts } from './helpers.mjs';
import { projectDataPath } from '../skills/geppetto-adopt/scripts/project-records.mjs';

const correction = 'You omitted the requested export.';
const positive = { requirements: { changes: false },
  feedback: { applies: true, on: 'The requested export was omitted.', action: 'Add the export.' },
  frustration: { applies: false } };

async function waitFor(probe) {
  const end = Date.now() + 8_000;
  do {
    const value = probe();
    if (value) return value;
    await pause(25);
  } while (Date.now() < end);
  assert.fail('Feedback worker did not report the expected event.');
}

function setup(t, harness = 'codex', extra = {}, classifierSetting = { enabled: true }) {
  const cwd = fixture(t, { maxRetries: 10, retryDelay: 100 });
  const local = fixture(t, { maxRetries: 10, retryDelay: 100 });
  git(cwd, ['init', '-q']);
  put(cwd, '.geppetto/config.json', { ...config(), hooks: { reviewGate: { enabled: false }, learnNudge: { enabled: false }, feedbackClassifier: classifierSetting ?? undefined } });
  git(cwd, ['add', '.']);
  const baseline = git(cwd, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'baseline']);
  assert.equal(baseline.status, 0, baseline.stderr);
  const preload = resolve(local, 'provider.mjs');
  const requests = resolve(local, 'requests.jsonl');
  const transcript = resolve(local, 'transcript.jsonl');
  put(local, 'transcript.jsonl', '');
  put(local, 'provider.mjs', "import { appendFileSync, cpSync, existsSync, readdirSync } from 'node:fs';\n"
    + "import { setTimeout as pause } from 'node:timers/promises';\n"
    + "const timeout = AbortSignal.timeout; AbortSignal.timeout = ms => timeout(ms === 10_000 && process.env.TEST_FEEDBACK_SLOW !== '1' ? 100 : ms);\n"
    + "globalThis.fetch = async (url, { body, signal }) => {\n"
    + "  const request = JSON.parse(body); appendFileSync(process.env.TEST_FEEDBACK_REQUESTS, JSON.stringify({ url, ...request })+'\\n');\n"
    + "  const text = request.state.maintainer_message;\n"
    + "  if (text.startsWith('timeout')) await pause(1000, undefined, { signal });\n"
    + "  while (text.startsWith('delayed') && !existsSync(process.env.TEST_FEEDBACK_RELEASE)) await pause(15, undefined, { signal });\n"
    + "  if (text.startsWith('invalid array')) return Response.json({ model: 'liquid/d1.3-ultra', answers: { label: { type: 'choice', choice: ['neither'] }, reason: { type: 'choice', choice: 'ordinary_steering' } } });\n"
    + "  if (text.startsWith('invalid')) return Response.json({ bad: true });\n"
    + "  const label = text.startsWith('Next') ? 'neither' : text.startsWith('Again') ? 'frustration' : 'correction';\n"
    + "  return Response.json({ model: 'liquid/d1.3-ultra-20261130', answers: { label: { type: 'choice', choice: label }, reason: { type: 'choice', choice: 'prior_omission' } }, usage: { cost: 0.00002 } });\n"
    + "};\n");
  const env = {
    OPENROUTER_API_KEY: 'synthetic-only',
    NODE_OPTIONS: '--import=' + pathToFileURL(preload).href, TEST_FEEDBACK_REQUESTS: requests,
    TEST_FEEDBACK_RELEASE: resolve(local, 'release'), ...extra,
  };
  const id = harness === 'codex' ? { turn_id: 'turn' } : {};
  const send = (hook_event_name, payload = {}) => {
    const result = invoke('hook.mjs', ['--harness', harness], {
      cwd, env, input: JSON.stringify({ cwd, session_id: 'session', ...id, hook_event_name, transcript_path: transcript, ...payload }),
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const row = text => appendFileSync(transcript, JSON.stringify(harness === 'codex'
    ? { type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text }] } }
    : { type: 'user', message: { role: 'user', content: text } }) + '\n');
  const journal = () => {
    const path = projectDataPath(cwd, 'hook-events.jsonl');
    return existsSync(path) ? get(cwd,path).trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  };
  const classifier = (status = 'classified') => journal().find(item => item.hook === 'feedbackClassifier' && item.status === status);
  const record = value => {
    const args = ['--record-turn', JSON.stringify(value), '--session', 'session'];
    if (id.turn_id) args.push('--turn', id.turn_id);
    const result = invoke('hook.mjs', args, { cwd, env });
    assert.equal(result.status, 0, result.stderr);
  };
  return { cwd, local, env, send, row, journal, classifier, record, requests };
}

for (const harness of ['codex', 'claude']) {
  test(harness + ' requests a current feedback decision exactly once', async t => {
    const f = setup(t, harness);
    if (harness === 'claude') f.row(correction);
    assert.deepEqual(f.send('UserPromptSubmit', { prompt: correction }), {});
    if (harness === 'codex') f.row(correction);
    const result = await waitFor(f.classifier);
    assert.equal(result.label, 'correction');
    assert.equal(result.costUsd, 0.00002);
    assert.ok(result.latencyMs >= 0);
    const stop = f.send('Stop');
    assert.equal(stop.decision, 'block');
    assert.match(stop.reason, /--record-turn/);
    assert.notEqual(f.send('Stop', { stop_hook_active: true }).decision, 'block');
    assert.equal(f.journal().filter(event => event.hook === 'feedbackStop' && event.status === 'block').length, 1);
    assert.ok(!JSON.stringify(f.journal()).includes(correction));
  });
}

test('ordinary messages and a positive decision close normally', async t => {
  const normal = setup(t);
  normal.send('UserPromptSubmit', { prompt: 'Next, export the document.' });
  assert.equal((await waitFor(normal.classifier)).label, 'neither');
  assert.equal(normal.send('Stop').decision, undefined);
  const decided = setup(t);
  decided.send('UserPromptSubmit', { prompt: 'Again, you omitted the requested export!' });
  decided.record(positive);
  assert.equal((await waitFor(decided.classifier)).label, 'frustration');
  assert.equal(decided.send('Stop').decision, undefined);
});

test('Stop does not wait for a pending classifier or reuse its late verdict', async t => {
  const f = setup(t, 'codex', { TEST_FEEDBACK_SLOW: '1' });
  f.send('UserPromptSubmit', { prompt: 'delayed correction' });
  await waitFor(() => existsSync(f.requests));
  assert.equal(f.send('Stop').decision, undefined);
  assert.equal(f.journal().find(row => row.hook === 'feedbackStop').status, 'pending');
  put(f.local, 'release', '');
  assert.equal((await waitFor(f.classifier)).label, 'correction');
  assert.equal(f.send('Stop', { stop_hook_active: true }).decision, undefined);
});

test('the legacy environment flag alone cannot activate the classifier', t => {
  for (const setting of [null, { enabled: false }]) {
    const off = setup(t, 'codex', { GEPPETTO_FEEDBACK_CLASSIFIER: '1' }, setting);
    off.send('UserPromptSubmit', { prompt: correction });
    assert.equal(off.send('Stop').decision, undefined);
    assert.equal(existsSync(off.requests), false);
    assert.ok(!off.journal().some(event => event.hook === 'feedbackClassifier' || event.hook === 'feedbackStop'));
  }
});

test('missing key, timeout and invalid responses never block', async t => {
  const noKey = setup(t, 'codex', { OPENROUTER_API_KEY: '' });
  noKey.send('UserPromptSubmit', { prompt: correction });
  assert.equal(noKey.send('Stop').decision, undefined);
  assert.equal(noKey.classifier('skipped').reason, 'missing-key');
  assert.equal(existsSync(noKey.requests), false);
  for (const [prompt, reason] of [['timeout request', 'timeout'], ['invalid response', 'invalid-response'], ['invalid array', 'invalid-response']]) {
    const f = setup(t);
    f.send('UserPromptSubmit', { prompt });
    assert.equal((await waitFor(() => f.classifier('failed'))).reason, reason);
    assert.equal(f.send('Stop').decision, undefined);
  }
});

test('a later user transcript row cannot inherit the earlier verdict', async t => {
  const f = setup(t);
  f.send('UserPromptSubmit', { prompt: correction });
  f.row(correction);
  await waitFor(f.classifier);
  f.row('Next, change the page title.');
  assert.equal(f.send('Stop').decision, undefined);
});

test('Codex does not upload notifications or marked pasted content', async t => {
  const f = setup(t);
  const notification = '[T3 Code: the agent in T3 thread "fixture" sent this message, not the user.]\n\n' + correction;
  f.send('UserPromptSubmit', { prompt: notification });
  assert.equal(f.send('Stop', { last_assistant_message: 'Done' }).decision, undefined);
  assert.equal(existsSync(f.requests), false);
  f.send('UserPromptSubmit', { turn_id: 'new-turn', prompt: correction + '\n<pasted_content id="1">\nPRIVATE_PAYLOAD\n</pasted_content id="1">' });
  await waitFor(f.classifier);
  const request = JSON.parse(get(f.local, f.requests));
  assert.deepEqual(Object.keys(request.state).sort(), ['maintainer_message', 'previous_assistant_reply']);
  assert.ok(!JSON.stringify(request).includes('PRIVATE_PAYLOAD'));
  assert.equal(request.model, 'liquid/d1.3-ultra');
});



test('Claude checks the review requirement before a classifier block', async t => {
  const f = setup(t, 'claude');
  put(f.cwd, '.geppetto/config.json', { ...config(), hooks: { reviewGate: { enabled: true, threshold: 1 }, learnNudge: { enabled: false }, feedbackClassifier: { enabled: true } } });
  git(f.cwd, ['add', '.']);
  git(f.cwd, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'enable review']);
  f.row(correction);
  f.send('UserPromptSubmit', { prompt: correction });
  await waitFor(f.classifier);
  put(f.cwd, 'export.mjs', 'export function output() {\n  return "example";\n}\n');
  const stop = f.send('Stop', { review_checkpoint: 'delivery' });
  assert.match(stop.reason, /Code changed without an independent review/);
  assert.equal(f.journal().some(event => event.hook === 'feedbackStop' && event.status === 'block'), false);
});

test('Hermes observes native text and the last assistant reply without stopping', async t => {
  const f = setup(t);
  const plugin = resolve(f.local, 'plugin');
  cpSync(resolve(scripts, '../assets/templates/hooks/hermes'), plugin, { recursive: true });
  put(plugin, 'settings.json', { node: process.execPath, scripts, projectRoot: f.cwd });
  const result = spawnSync('python', ['-B', '-c', `
import runpy, sys, types
plugins = types.ModuleType('hermes_cli.plugins')
plugins._resolve_hook_callback_timeout = lambda: 10
sys.modules['hermes_cli'] = types.ModuleType('hermes_cli')
sys.modules['hermes_cli.plugins'] = plugins
hook = runpy.run_path(sys.argv[1])
hook['before_turn'](session_id='entry', turn_id='hermes-turn',
                    user_message='You omitted the requested export.',
                    conversation_history=[
                        {'role': 'user', 'content': 'Do not send history'},
                        {'role': 'assistant', 'content': 'Previous reply ' + 'word ' * 200},
                        {'role': 'assistant', 'content': 'Do not send tool call', 'tool_calls': ['example']},
                    ])
assert hook['after_turn'](session_id='rotated', turn_id='hermes-turn') is None
pem = '-----BEGIN PRIVATE KEY-----' + chr(10) + ('example/+key/' * 4 + chr(10)) * 20 + '-----END PRIVATE KEY-----'
hook['before_turn'](session_id='rotated', turn_id='hermes-pem',
                    user_message='You omitted the requested export.',
                    conversation_history=[{'role': 'assistant', 'content': pem}])
assert hook['after_turn'](session_id='rotated', turn_id='hermes-pem') is None
token = 'sk-' + 'synthetic-only-' * 5
hook['before_turn'](session_id='rotated', turn_id='hermes-credential',
                    user_message='You omitted the requested export.',
                    conversation_history=[{'role': 'assistant', 'content': 'word ' * 119 + token}])
assert hook['after_turn'](session_id='rotated', turn_id='hermes-credential') is None
`, resolve(plugin, '__init__.py')], { cwd: f.cwd, env: { ...process.env, ...f.env }, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const classified = await waitFor(() => {
    const rows = f.journal().filter(event => event.hook === 'feedbackClassifier' && event.status === 'classified');
    return rows.length === 3 ? rows : null;
  });
  assert.ok(classified.every(row => row.delivery === 'observe-only'));
  assert.ok(classified.some(row => row.turnId === 'hermes-turn'));
  const requests = get(f.local, f.requests).trim().split('\n').map(JSON.parse);
  const request = requests.find(row => row.state.previous_assistant_reply.startsWith('Previous reply'));
  assert.ok(requests.some(row => row.state.previous_assistant_reply === '[REDACTED]'));
  assert.ok(!JSON.stringify(requests).includes('example/+key/'));
  assert.ok(requests.some(row => row.state.previous_assistant_reply.endsWith('[REDA')));
  assert.ok(!JSON.stringify(requests).includes('sk-sy'));
  assert.equal(request.state.maintainer_message, correction);
  assert.ok(request.state.previous_assistant_reply.startsWith('Previous reply'));
  assert.ok(request.state.previous_assistant_reply.length <= 600);
  assert.equal(JSON.stringify(request).includes('Do not send'), false);
  assert.equal(f.journal().some(event => event.hook === 'feedbackStop'), false);
});

test('Stop ignores a classifier result when the entry row disagrees and no matching row arrives', async t => {
  for (const beforeSubmit of [true, false]) {
    const f = setup(t);
    const ordinary = 'Next, change the page title.';
    if (beforeSubmit) f.row(ordinary);
    f.send('UserPromptSubmit', { prompt: correction });
    if (!beforeSubmit) f.row(ordinary);
    await waitFor(f.classifier);
    assert.equal(f.send('Stop').decision, undefined);
    assert.equal(f.journal().find(row => row.hook === 'feedbackStop').status, 'unverified');
  }
});

test('the previous reply is sent once and omitted from archived turn state', async t => {
  const f = setup(t);
  const previous = 'This reply belongs only to the next prompt.';
  f.send('UserPromptSubmit', { prompt: 'Next, export the document.' });
  await waitFor(f.classifier);
  assert.equal(f.send('Stop', { last_assistant_message: previous }).decision, undefined);
  f.send('UserPromptSubmit', { turn_id: 'next-turn', prompt: 'Next, rename the title.' });
  await waitFor(() => f.journal().find(row => row.hook === 'feedbackClassifier' && row.turnId === 'next-turn'));
  const requests = get(f.local, f.requests).trim().split('\n').map(JSON.parse);
  assert.deepEqual(requests.map(row => row.state.previous_assistant_reply), ['', previous]);
  const states = resolve(f.cwd, '.geppetto/hook-state');
  const stored = readdirSync(states).filter(name => name.endsWith('.json')).map(name => get(states, name));
  assert.equal(stored.some(text => text.includes(previous)), false);
});

test('Stop fails open when an unavailable transcript replaces an absent transcript', async t => {
  const f = setup(t);
  f.send('UserPromptSubmit', { prompt: correction, transcript_path: undefined });
  await waitFor(f.classifier);
  put(f.local, 'transcript.jsonl', 'invalid JSONL\n');
  assert.equal(f.send('Stop').decision, undefined);
  assert.equal(f.journal().find(row => row.hook === 'feedbackStop').status, 'unverified');
});

test('an earlier Codex Stop preserves the current turn classifier result', async t => {
  const f = setup(t);
  f.send('UserPromptSubmit', { prompt: 'Next, export the document.' });
  await waitFor(f.classifier);
  f.send('UserPromptSubmit', { turn_id: 'next-turn', prompt: correction });
  await waitFor(() => f.journal().find(row => row.hook === 'feedbackClassifier' && row.turnId === 'next-turn'));
  assert.equal(f.send('Stop').decision, undefined);
  assert.equal(f.send('Stop', { turn_id: 'next-turn' }).decision, 'block');
});

test('steering without shareable prose supersedes a prior positive result', async t => {
  const f = setup(t);
  f.send('UserPromptSubmit', { prompt: correction });
  await waitFor(f.classifier);
  const fence = String.fromCharCode(96).repeat(3);
  f.send('UserPromptSubmit', { prompt: fence + 'js\nconst privateFixture = 1;\n' + fence });
  assert.equal(f.send('Stop').decision, undefined);
  assert.equal(get(f.local, f.requests).trim().split('\n').length, 1);
});
