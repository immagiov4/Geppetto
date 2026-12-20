import './setup.mjs';
import { projectDataPath } from '../skills/geppetto-adopt/scripts/project-records.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

test('Hermes finishes a requirements-only turn under the entry session after rotation', () => {
  const directory = mkdtempSync(join(tmpdir(), 'hermes-entry-'));
  try {
    const plugin = join(directory, 'plugin');
    cpSync('skills/geppetto-adopt/assets/templates/hooks/hermes', plugin, { recursive: true });
    writeFileSync(join(plugin, 'settings.json'), '{}');
    execFileSync('python', ['-B', '-c', `
import runpy, sys
hooks = runpy.run_path(sys.argv[1])
observed = []
def bridge(event):
    observed.append(event)
    return {'memory': '', 'turnChecks': '', 'learning': ''}
hooks['before_turn'].__globals__['_run'] = bridge
assert hooks['before_turn'](session_id='entry', turn_id='turn') is None
hooks['after_turn'](session_id='rotated', turn_id='turn')
assert observed == [
    {'phase': 'begin', 'session_id': 'entry', 'turn_id': 'turn'},
    {'phase': 'finish', 'session_id': 'entry', 'turn_id': 'turn'},
], observed
`, join(plugin, '__init__.py')], { windowsHide: true });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('Hermes requests positive-only decisions on entry and records direct turns on exit', () => {
  const directory = mkdtempSync(join(homedir(), 'hermes-turn-'));
  try {
    const root = join(directory, 'profile');
    const scripts = resolve('skills/geppetto-adopt/scripts');
    const plugin = join(directory, 'plugin');
    cpSync('skills/geppetto-adopt/assets/templates/hooks/hermes', plugin, { recursive: true });
    mkdirSync(join(root, '.geppetto'), { recursive: true });
    const configPath = join(root, '.geppetto/config.json');
    const config = {
      screen: { shareSource: true },
      hooks: { reviewGate: { enabled: false }, signalLearning: { enabled: false }, learnNudge: { minToolCalls: 1 } },
    };
    writeFileSync(configPath, JSON.stringify(config));
    writeFileSync(join(plugin, 'settings.json'), JSON.stringify({ projectRoot: root, scripts }));
    const bridge = (phase, turn_id, extra = {}) => JSON.parse(execFileSync(process.execPath, [join(plugin, 'bridge.mjs')], { cwd: root, input: JSON.stringify({ phase, turn_id, session_id: 'a', ...extra }), windowsHide: true }));
    const context = bridge('begin', 'correction').turnChecks;
    assert.match(context ?? '', /Plain steering/);
    assert.match(context, /correction.*geppetto-learn/i);
    assert.match(context, /no verifiable lesson owner/i);
    assert.match(context, /--record-turn.*--session "a" --turn "correction"/);
    const executable = process.execPath.replaceAll('\\', '/');
    assert.ok(context.includes(`'${executable.replaceAll("'", "'\\''")}'`));
    const record = (input, turn = 'correction') => execFileSync(process.execPath, [join(scripts, 'hook.mjs'), '--record-turn', JSON.stringify(input), '--session', 'a', '--turn', turn], { cwd: root, env: { ...process.env, OPENROUTER_API_KEY: 'synthetic-screen-key' }, windowsHide: true });
    const correction = { requirements: { changes: true, what: 'Correct report totals', foundation: false }, feedback: { applies: true, on: 'Wrong count', action: 'Correct the count' }, frustration: { applies: true, cause: 'Repeated wrong count', prevention: 'Check the tally' }, userCorrection: true };
    record(correction);
    record({ learning: { outcome: 'one-off', reason: 'Mistyped an isolated synthetic value' } });
    bridge('tool', 'correction', { tool_call_id: 'deferred', can_remind: false });
    const next = bridge('begin', 'other');
    bridge('finish', 'correction'); bridge('finish', 'correction');
    bridge('finish', 'other');
    bridge('begin', 'steering'); bridge('finish', 'steering');
    config.hooks.learnNudge.minToolCalls = 100;
    writeFileSync(configPath, JSON.stringify(config));
    bridge('begin', 'learning-error');
    record(correction, 'learning-error');
    assert.ok(bridge('tool', 'learning-error', { tool_call_id: 'assessed', can_remind: true }).learning,
      'the recorded correction qualifies below the activity threshold');
    record({ learning: { outcome: 'one-off', reason: 'Synthetic outcome whose signal has already closed', key: 'closed-signal' } }, 'learning-error');
    bridge('finish', 'learning-error');

    const signal = args => execFileSync(process.execPath, [join(scripts, 'signal.mjs'), ...args], { cwd: root, encoding: 'utf8', windowsHide: true });
    const observe = session => signal(['Check the reported total', '--key', 'reopened', '--session', session, '--category', 'workflow']);
    observe('first-observation');
    bridge('begin', 'late-signal');
    record({ ...correction, learning: { outcome: 'one-off', reason: 'Closed the first occurrence', key: 'reopened' } }, 'late-signal');
    bridge('begin', 'observing-again');
    signal(['--close', 'reopened', '--reference', 'synthetic-fix', '--reason', 'Closed the first occurrence']);
    observe('second-observation');
    bridge('finish', 'late-signal');
    assert.ok(JSON.parse(signal(['--list'])).includes('reopened'), 'a late completion leaves the newer occurrence open');

    rmSync(configPath);
    assert.ok(bridge('begin', 'standalone').turnChecks, 'a standalone profile uses the default turn checks');
    record(correction, 'standalone');
    bridge('finish', 'standalone');
    const rows = readFileSync(join(root, '.geppetto/turns.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(rows.map(row => [row.sessionId, row.turnId, row.userCorrection]), [
      ['a', 'correction', true], ['a', 'learning-error', true], ['a', 'late-signal', true],
    ]);
    const standalone = JSON.parse(readFileSync(projectDataPath(root, 'turns.jsonl'), 'utf8'));
    assert.deepEqual([standalone.sessionId, standalone.turnId, standalone.userCorrection], ['a', 'standalone', true]);
    assert.deepEqual(rows[0].requirements, correction.requirements);
    assert.equal(rows[0].edited, null, 'Hermes does not observe edits through the turn gate');
    assert.ok(next.learning, 'the next turn recovers the deferred reminder');
    const diagnostics = readFileSync(join(root, '.geppetto/hook-events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(diagnostics.some(row => row.turnId === 'learning-error' && row.hook === 'completion' && row.status === 'error'));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('Hermes sends prompt text only when classifier configuration explicitly enables it', t => {
  const directory = mkdtempSync(join(tmpdir(), 'hermes-classifier-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const plugin = join(directory, 'plugin');
  cpSync('skills/geppetto-adopt/assets/templates/hooks/hermes', plugin, { recursive: true });
  mkdirSync(join(directory, '.geppetto'));
  writeFileSync(join(plugin, 'settings.json'), JSON.stringify({ projectRoot: directory }));
  execFileSync('python', ['-B', '-c', `
import json, runpy, sys
from pathlib import Path
hooks = runpy.run_path(sys.argv[1])
config = Path(sys.argv[2]) / '.geppetto' / 'config.json'
observed = []
def bridge(event):
    observed.append(event)
    return {'memory': '', 'turnChecks': '', 'learning': ''}
before_turn = hooks['before_turn']
before_turn.__globals__['_run'] = bridge
for settings in ([], {'hooks': 'invalid'}, {'hooks': {'feedbackClassifier': {'enabled': 1}}}):
    config.write_text(json.dumps(settings), encoding='utf-8')
    before_turn(session_id='entry', user_message='synthetic prompt')
    assert 'prompt' not in observed[-1], observed[-1]
config.write_text(json.dumps({'hooks': {'feedbackClassifier': {'enabled': True}}}), encoding='utf-8')
before_turn(session_id='entry', user_message='synthetic prompt')
assert observed[-1]['prompt'] == 'synthetic prompt'
`, join(plugin, '__init__.py'), directory], { windowsHide: true });
});
