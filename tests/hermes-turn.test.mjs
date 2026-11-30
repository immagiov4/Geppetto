import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
  const directory = mkdtempSync(join(tmpdir(), 'hermes-turn-'));
  try {
    const root = join(directory, 'profile');
    const scripts = resolve('skills/geppetto-adopt/scripts');
    const plugin = join(directory, 'plugin');
    cpSync('skills/geppetto-adopt/assets/templates/hooks/hermes', plugin, { recursive: true });
    cpSync('.geppetto/config.json', join(root, '.geppetto/config.json'));
    writeFileSync(join(root, '.geppetto/config.json'), JSON.stringify({ hooks: { reviewGate: { enabled: false } } }));
    writeFileSync(join(plugin, 'settings.json'), JSON.stringify({ projectRoot: root, scripts }));
    const bridge = (phase, turn_id, session_id = 'a') => JSON.parse(execFileSync(process.execPath, [join(plugin, 'bridge.mjs')], { cwd: root, input: JSON.stringify({ phase, turn_id, session_id }) }));
    const context = bridge('begin', 'correction').turnChecks;
    assert.match(context ?? '', /Plain steering/);
    assert.match(context, /correction.*geppetto-learn/i);
    assert.match(context, /no verifiable lesson owner/i);
    assert.match(context, /--record-turn.*--session "a" --turn "correction"/);
    const record = input => execFileSync(process.execPath, [join(scripts, 'hook.mjs'), '--record-turn', JSON.stringify(input), '--session', 'a', '--turn', 'correction'], { cwd: root });
    record({ requirements: { changes: false }, feedback: { applies: true, on: 'Wrong count', action: 'Correct the count' }, frustration: { applies: true, cause: 'Repeated wrong count', prevention: 'Check the tally' }, userCorrection: true });
    record({ learning: { outcome: 'one-off', reason: 'Mistyped an isolated synthetic value' } });
    bridge('begin', 'other', 'b'); bridge('finish', 'other', 'b');
    bridge('finish', 'correction'); bridge('finish', 'correction');
    bridge('begin', 'steering'); bridge('finish', 'steering');
    const rows = readFileSync(join(root, '.geppetto/turns.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(rows.map(row => [row.sessionId, row.turnId, row.userCorrection]), [['a', 'correction', true]]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
