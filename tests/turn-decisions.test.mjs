import { projectDataPath } from '../skills/geppetto-adopt/scripts/project-records.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { fixture, put, get, git, invoke, config } from './helpers.mjs';
import { handleEvent, recordTurn } from '../skills/geppetto-adopt/scripts/hook.mjs';
import { UsageError } from '../skills/geppetto-adopt/scripts/common.mjs';

const decision = { requirements: { changes: false }, feedback: { applies: false }, frustration: { applies: false } };
function project(t) {
  const cwd = fixture(t);
  for (const args of [['init', '-q'], ['config', 'user.name', 'Fixture'], ['config', 'user.email', 'fixture@example.invalid']]) git(cwd, args);
  put(cwd, 'README.md', '# Fixture'); put(cwd, '.geppetto/config.json', { ...config(), hooks: { signalLearning: { enabled: false } } });
  git(cwd, ['add', '.']); git(cwd, ['commit', '-qm', 'baseline']);
  const send = (kind, extra = {}) => handleEvent({ cwd, session_id: 'session', turn_id: 'turn', hook_event_name: kind, ...extra });
  const record = (value, session = 'session', turn = 'turn') => invoke('hook.mjs', ['--record-turn', JSON.stringify(value), '--session', session, '--turn', turn], { cwd });
  return { cwd, send, record };
}
test('positive decisions require meaningful reasons, and continuation is accepted', async t => {
  const { cwd, send, record } = project(t); await send('UserPromptSubmit');
  const reject = value => assert.rejects(recordTurn(cwd, 'session', 'turn', value), UsageError, JSON.stringify(value));
  for (const placeholder of ['n/a', 'none', '-', 'ok', 'no', 'TBD', '**none**', ' ']) {
    for (const value of [
      { ...decision, requirements: { changes: true, what: placeholder } },
      { ...decision, feedback: { applies: true, on: placeholder, action: 'Checked the requested correction.' } },
      { ...decision, frustration: { applies: true, cause: 'Repeated scope mistake.', prevention: placeholder } },
    ]) await reject(value);
  }
  for (const value of [{}, { requirements: { changes: 'false' } }, { continuation: true, feedback: {} }, { ...decision, review: { status: 'reviewed' } }, { ...decision, requirements: { changes: true, what: 'A\nB' } }]) await reject(value);
  assert.equal(record({ ...decision, requirements: { changes: true, what: 'n/a' } }).status, 2);
  assert.equal(record({ continuation: true }).status, 0); assert.deepEqual(await send('Stop'), {});
  assert.equal(JSON.parse(get(cwd, projectDataPath(cwd, 'turns.jsonl'))).continuation, true);
});
test('Stop without prior events stays silent and initializes recording and the command accepts JSON stdin', async t => {
  const { cwd, send } = project(t);
  assert.deepEqual(await send('Stop'), {});
  const result = invoke('hook.mjs', ['--record-turn', '-', '--session', 'session', '--turn', 'turn'], { cwd, input: JSON.stringify(decision) });
  assert.equal(result.status, 0, result.stderr); assert.deepEqual(await send('Stop'), {});
});

test('a combined decision records learning and identifies the invalid field on rejection', async t => {
  const { cwd, send, record } = project(t);
  await send('UserPromptSubmit');
  const learning = { outcome: 'covered', path: 'README.md', reason: 'The existing project rule covers the complaint.' };
  const combined = {
    ...decision,
    frustration: { applies: true, cause: 'Repeated loss of a draft.', prevention: 'Preserve the latest draft.' },
    learning,
  };
  put(cwd, 'owners/rule.md', '# Rule');
  symlinkSync(resolve(cwd, 'owners'), resolve(cwd, 'linked'), 'junction');
  for (const [value, wrongField] of [
    [{ ...combined, feedback: { applies: 'false' } }, /feedback\.applies/],
    [{ ...combined, feedback: { applies: false, unsupported: true } }, /feedback\.unsupported/],
    [{ ...combined, learning: { ...learning, reason: 'n/a' } }, /learning\.reason/],
    [{ ...combined, learning: { ...learning, path: 'linked/rule.md' } }, /learning\.path/],
    [{ ...combined, requirements: { changes: true, what: 'A different outcome is needed.', foundation: 42 } }, /requirements\.foundation/],
    [{ ...combined, review: {} }, /review/],
  ]) {
    const rejected = record(value);
    assert.equal(rejected.status, 2);
    assert.match(rejected.stderr, wrongField);
  }
  const saved = record(combined);
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(record({ ...decision, frustration: combined.frustration }).status, 0);
  assert.deepEqual(await send('Stop'), {});
  const turn = JSON.parse(get(cwd, projectDataPath(cwd, 'turns.jsonl')));
  assert.deepEqual(turn.frustration, combined.frustration);
});
