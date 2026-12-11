import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { resolve } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { config, fixture, get, git, put, reviewFixture } from './helpers.mjs';
import { recordReview } from '../skills/geppetto-adopt/scripts/hook.mjs';
import { reviewMaterialSeal } from '../skills/geppetto-adopt/scripts/review-evidence.mjs';

test('record-review checks each OpenCode stage against a fresh native session export', async t => {
  const root = fixture(t);
  git(root, ['init', '-q']);
  put(root, 'app', 'before');
  put(root, '.geppetto/config.json', config());
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  put(root, 'app', 'after');
  const evidence = reviewFixture(t, root, 'passed', 'HEAD', fixture(t), { strategy: 'generic' });
  const metrics = JSON.parse(get(evidence, 'metrics.json'));
  metrics.runtime = 'opencode';
  const sessions = new Map();
  for (const [index, call] of metrics.calls.entries()) {
    const sessionID = metrics.thread_ids[index] = 'ses_fixture' + index;
    const text = get(evidence, call.stage + '.json');
    const prompt = 'Review material SHA-256: ' + reviewMaterialSeal(metrics.case_fingerprint) + '\nReview stage: ' + call.stage;
    const model = 'test/example';
    Object.assign(call, { requested_model: model, effective: { model: model + '#default' }, elapsed_seconds: 1,
      prompt_sha256: createHash('sha256').update(prompt).digest('hex') });
    const messages = [{ type: 'user', text: prompt },
      { type: 'assistant', id: 'msg_1', agent: 'geppetto-review', model: { providerID: 'test', id: 'example', variant: 'default' },
        content: [{ type: 'text', text }, { type: 'tool', name: 'read', state: { status: 'completed', input: { path: 'after/app' } } }] }, { type: 'idle', outcome: 'succeeded' }];
    sessions.set(sessionID, { info: { id: sessionID, outcome: 'succeeded' }, messages });
    put(evidence, call.stage + '.events.jsonl', [
      { type: 'text', sessionID, part: { messageID: 'msg_1', text } },
      { type: 'step_finish', sessionID, part: { messageID: 'msg_1', reason: 'stop', tokens: { output: 4 } } },
    ].map(JSON.stringify).join('\n'));
  }
  put(evidence, 'metrics.json', metrics);
  const spawn = childProcess.spawnSync;
  const bin = fixture(t);
  if (process.platform === 'win32') {
    const path = process.env.PATH, denied = fixture(t), stat = fs.statSync;
    put(bin, 'opencode.exe', '');
    process.env.PATH = [denied, bin, path].join(';');
    t.after(() => { process.env.PATH = path; });
    t.mock.method(fs, 'statSync', (file, options) => {
      if (file === resolve(denied, 'opencode.exe')) throw Object.assign(new Error('Denied'), { code: 'EACCES' });
      return stat(file, options);
    });
  }
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (command === 'git') return spawn(command, args, options);
    assert.equal(command, process.platform === 'win32' ? resolve(bin, 'opencode.exe') : 'opencode');
    assert.deepEqual(args, ['session', 'export', args[2], '--standalone']);
    assert.ok(sessions.has(args[2]));
    return { status: 0, stdout: JSON.stringify(sessions.get(args[2])) };
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const record = () => recordReview(root, 'HEAD', 'passed', { evidence });
  await record();
  const corruptions = [
    ({ messages }) => { messages[1].content[1].state.input.path = '../outside'; },
    ({ info }) => { info.fork = { sessionID: 'ses_other' }; },
    ({ messages }) => { messages[1].model.id = 'other'; },
    ({ messages }) => { messages[1].content[0].text = '{}'; },
    ({ messages }) => { messages[1].content.push({ type: 'tool', name: 'edit' }); },
    ({ messages }) => { messages[0].text += ' changed'; },
    ({ messages }) => { messages.at(-1).outcome = 'failed'; },
    ({ messages }) => { messages.unshift(messages[0]); },
  ];
  for (const [id, session] of sessions) {
    for (const alter of corruptions) {
      const changed = structuredClone(session);
      alter(changed);
      sessions.set(id, changed);
      await assert.rejects(record, /completed independent review/);
    }
    sessions.set(id, session);
  }
});
