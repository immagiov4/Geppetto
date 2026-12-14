import { projectDataPath } from '../skills/geppetto-adopt/scripts/project-records.mjs';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import nativeFs from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { withCommandDeadline } from '../skills/geppetto-adopt/scripts/common.mjs';
import { readTurnState } from '../skills/geppetto-adopt/scripts/turn-messages.mjs';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { fixture, put, get, git, invoke, config, restoreEnv } from './helpers.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { handleEvent, recordTurn } from '../skills/geppetto-adopt/scripts/hook.mjs';
import { reviewResult, turnPolicy } from '../skills/geppetto-adopt/scripts/turn-checks.mjs';
const decision = { requirements: { changes: false }, feedback: { applies: false }, frustration: { applies: false } };
function project(t, settings = {}, nested = false) {
  const root = fixture(t), home = fixture(t), cwd = nested ? resolve(root, 'app') : root;
  for (const args of [['init', '-q'], ['config', 'user.name', 'Fixture'], ['config', 'user.email', 'fixture@example.invalid']]) git(root, args);
  put(cwd, 'README.md', '# Fixture'); put(cwd, '.geppetto/config.json', { ...config(), memory: { choice: 'none' }, hooks: { learnNudge: { enabled: false }, signalLearning: { enabled: false } }, ...settings });
  git(cwd, ['add', '.']); git(cwd, ['commit', '-qm', 'baseline']);
  const send = (kind, extra = {}) => handleEvent({ cwd, session_id: 'session', turn_id: 'turn', hook_event_name: kind, ...extra }, { home });
  const edit = (extra = {}) => send('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: 'README.md' }, ...extra });
  const record = (value, session = 'session', turn = 'turn') => invoke('hook.mjs', ['--record-turn', JSON.stringify(value), '--session', session, '--turn', turn], { cwd });
  const rows = () => get(cwd, projectDataPath(cwd, 'turns.jsonl')).trim().split('\n').map(JSON.parse);
  return { root, cwd, home, send, edit, record, rows };
}
const denied = result => result.hookSpecificOutput?.permissionDecision === 'deny';
test('a Codex prompt deadline leaves one diagnostic and a retry can start the turn', async t => {
  const { cwd, send, record } = project(t);
  const diagnostic = t.mock.method(console, 'error', () => {});
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await withCommandDeadline(0, () => send('UserPromptSubmit', { prompt: 'private text' })), {});
  }
  assert.equal(diagnostic.mock.callCount(), 2);
  const rows = get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse);
  const errors = rows.filter(row => row.hook === 'completion' && row.phase === 'UserPromptSubmit');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].status, 'error');
  assert.equal(errors[0].sessionId, 'session');
  assert.equal(errors[0].turnId, 'turn');
  assert.match(errors[0].error, /execution budget/);
  assert.doesNotMatch(JSON.stringify(rows), /private text/);
  assert.equal(await readTurnState(cwd, 'session'), null);
  assert.match(record(decision).stderr, /UserPromptSubmit.*hook-events\.jsonl/);
  assert.match(invoke('hook.mjs', ['--current-turn', '--session', 'session'], { cwd }).stderr, /UserPromptSubmit.*hook-events\.jsonl/);
  await send('UserPromptSubmit');
  assert.equal(record(decision).status, 0);
});
test('a replaced file is hashed using the length of the opened file', async t => {
  const { cwd, send } = project(t);
  const path = resolve(cwd, 'replaced.md'), stat = fs.lstat;
  put(cwd, 'replaced.md', 'a');
  const check = t.mock.method(fs, 'lstat', async (file, ...args) => {
    const entry = await stat(file, ...args);
    if (file === path && entry.size === 1) put(cwd, 'replaced.md', 'replacement');
    return entry;
  });
  syncBuiltinESMExports();
  try { await send('UserPromptSubmit'); }
  finally { check.mock.restore(); syncBuiltinESMExports(); }
  const { learningFiles } = await readTurnState(cwd, 'session');
  assert.equal(learningFiles['replaced.md'], createHash('sha256').update('replacement').digest('hex'));
});
test('an unreadable empty file fails the whole baseline', async t => {
  const { cwd, send } = project(t);
  put(cwd, 'unreadable.md', '');
  const open = fs.open;
  const blocked = t.mock.method(fs, 'open', async (file, ...args) => {
    if (file === resolve(cwd, 'unreadable.md')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return open(file, ...args);
  });
  syncBuiltinESMExports();
  try { await assert.rejects(send('UserPromptSubmit'), { code: 'EACCES' }); }
  finally { blocked.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(await readTurnState(cwd, 'session'), null);
});
test('a growing file cannot extend the turn baseline beyond its initial length', async t => {
  const { cwd, send } = project(t);
  const name = 'growing.md', path = resolve(cwd, name), initial = 'a'.repeat(150000);
  put(cwd, name, initial);
  put(cwd, 'empty.md', '');
  const open = fs.open;
  const streams = t.mock.method(fs, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file === path) {
      const stat = handle.stat.bind(handle);
      handle.stat = async () => {
        const info = await stat();
        nativeFs.appendFileSync(path, 'appended');
        return info;
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  try { await send('UserPromptSubmit'); }
  finally { streams.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(get(cwd, name).length, initial.length + 'appended'.length);
  const { learningFiles } = await readTurnState(cwd, 'session');
  assert.equal(learningFiles[name], createHash('sha256').update(initial).digest('hex'));
  assert.equal(learningFiles['empty.md'], createHash('sha256').digest('hex'));
});
test('turn entry overlaps a bounded number of file checks and preserves the learning baseline', async t => {
  const { cwd, send } = project(t);
  put(cwd, '.gitignore', 'notes/ignored.md\n');
  put(cwd, 'notes/ignored.md', 'ignored');
  const notes = Array.from({ length: 19 }, (_, i) => 'notes/' + String(i).padStart(2, '0') + '.md');
  for (const name of notes) put(cwd, name, name);
  const original = fs.lstat;
  let active = 0, peak = 0;
  const stat = t.mock.method(fs, 'lstat', async (path, ...args) => {
    if (!String(path).startsWith(resolve(cwd, 'notes'))) return original(path, ...args);
    peak = Math.max(peak, ++active);
    try { return await original(path, ...args); } finally { active--; }
  });
  syncBuiltinESMExports();
  try { await send('UserPromptSubmit'); }
  finally { stat.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(peak > 1 && peak < notes.length, 'peak simultaneous checks: ' + peak);
  const { learningFiles } = await readTurnState(cwd, 'session');
  assert.deepEqual(Object.keys(learningFiles).filter(name => name.startsWith('notes/')), notes);
  const hash = data => createHash('sha256').update(data).digest('hex');
  assert.equal(learningFiles['README.md'], hash('# Fixture'));
  for (const name of notes) assert.equal(learningFiles[name], hash(name));
});
test('F1: PreToolUse and PostToolUse errors fail open with one diagnostic; audit/install validate config', async t => {
  const diagnostic = t.mock.method(console, 'error', () => {});
  for (const broken of ['config', 'state']) {
    const { cwd, send } = project(t); await send('UserPromptSubmit');
    const state = readdirSync(resolve(cwd, '.geppetto/hook-state')).find(name => /^review-turn-.*\.json$/.test(name));
    put(cwd, broken === 'config' ? '.geppetto/config.json' : `.geppetto/hook-state/${state}`, '{');
    for (const hook_event_name of ['PreToolUse', 'PostToolUse']) for (const tool_name of ['Read', 'Edit', 'exec_command']) {
      diagnostic.mock.resetCalls();
      const event = { tool_name, tool_input: { cmd: 'Get-Content README.md' } };
      assert.deepEqual(await send(hook_event_name, event), {});
      assert.equal(diagnostic.mock.callCount(), 1);
      assert.match(diagnostic.mock.calls[0].arguments[0], /Geppetto.*diagnostic/);
    }
  }
  const { cwd, send } = project(t, { turnChecks: { rearmOn: [{ tool: '[' }] } });
  for (const kind of ['PreToolUse', 'PostToolUse']) assert.deepEqual(await send(kind, { tool_name: 'Read', tool_input: {} }), {});
  const audit = invoke('audit.mjs', ['--verify', '--json'], { cwd }); assert.notEqual(audit.status, 0); assert.match(audit.stdout + audit.stderr, /turnChecks/);
  const install = invoke('install.mjs', ['--target', 'claude', '--project', cwd, '--dry-run'], { cwd }); assert.notEqual(install.status, 0); assert.match(install.stderr, /turnChecks/);
  const malformed = invoke('hook.mjs', [], { cwd, input: '{' }); assert.equal(malformed.status, 0); assert.deepEqual(JSON.parse(malformed.stdout), {}); assert.equal(malformed.stderr.trim().split(/\r?\n/).length, 1);
});
test('F2: read-only shell reproductions run without a decision request', async t => {
  const { cwd, send } = project(t); put(cwd, 'README.md', 'sed\n'); await send('UserPromptSubmit');
  for (const [executable, args, command] of [
    ['node', ['-e', "console.log('write(')"], 'node -e "console.log(\'write(\')"'],
    ['python', ['-c', "print('write(')"], 'python -c "print(\'write(\')"'],
    ['rg', ['sed', '-i', 'README.md'], 'rg sed -i README.md'],
  ]) {
    const event = { tool_name: 'Bash', tool_input: { command } };
    assert.deepEqual(await send('PreToolUse', event), {});
    const result = spawnSync(executable, args, { cwd, encoding: 'utf8', windowsHide: true }); assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(await send('PostToolUse', event), {});
  }
  assert.equal(get(cwd, 'README.md'), 'sed\n'); assert.deepEqual(await send('Stop'), {});
  assert.equal(existsSync(projectDataPath(cwd, 'turns.jsonl')), false);
});
test('F2: shell effects on clean, dirty, untracked and staged paths leave reads open and require a decision before a native edit', async t => {
  for (const mode of ['clean', 'dirty', 'untracked', 'staged']) {
    const { cwd, send, edit, rows } = project(t);
    const path = mode === 'untracked' ? 'new.txt' : 'README.md';
    if (['dirty', 'untracked'].includes(mode)) put(cwd, path, 'before\n');
    await send('UserPromptSubmit');
    const event = { tool_name: 'Bash', tool_input: { command: 'arbitrary-program' } };
    assert.deepEqual(await send('PreToolUse', event), {});
    put(cwd, path, 'after!\n'); if (mode === 'staged') git(cwd, ['add', path]);
    await send('PostToolUse', event);
    const read = { tool_name: 'Read', tool_input: { file_path: path } };
    assert.deepEqual(await send('PreToolUse', read), {});
    assert.ok(denied(await edit()), mode);
    assert.deepEqual(await recordTurn(cwd, 'session', 'turn', decision), decision);
    await send('PostToolUse', event); assert.deepEqual(await send('PreToolUse', read), {});
    await send('Stop'); assert.equal(rows()[0].edited, true);
  }
});
const feedbackObserved = cwd => get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse)
  .some(row => row.status === 'feedback-result');
const defaultReviewPolicy = turnPolicy({});
test('F3: gh review intent survives options and positional argument placement', () => {
  for (const command of ['gh api --method GET repos/o/r/pulls/12/comments', 'gh api -H "Accept: application/vnd.github+json" repos/o/r/pulls/12/comments', 'gh --repo o/r pr view 12 --comments', 'gh -R o/r pr checks 12', 'gh api --hostname github.com --jq . repos/o/r/pulls/12/reviews', 'gh api --preview fixture repos/o/r/pulls/12/comments', 'gh pr view --repo=o/r --comments=true 12', 'gh run view --job 1 12 --log-failed']) {
    assert.equal(reviewResult({ tool_name: 'Bash', tool_input: { command } }, defaultReviewPolicy), true, command);
  }
});
test('N1: each shell command owns its review flags and help request', () => {
  for (const separator of [';', '&&', '||', '|', '\n', '\r\n']) {
    for (const [left, right, expected] of [
      ['gh pr view 12', 'echo --comments', false],
      ['echo --comments', 'gh pr view 12', false],
      ['gh pr view 12 --comments', 'echo --help', true],
      ['echo --help', 'gh pr view 12 --comments', true],
      ['gh pr view 12 --comments --help', 'echo done', false],
      ['echo done', 'gh pr view 12 --comments --help', false],
    ]) {
      const command = `${left}${separator}${right}`;
      assert.equal(reviewResult({ tool_name: 'Bash', tool_input: { command } }, defaultReviewPolicy), expected, command);
    }
  }
});
test('N1: quoted separators stay within arguments and pipelines retain review intent', () => {
  for (const [command, expected] of [
    ['echo "unrelated; gh pr view 12 --comments"', false],
    ["echo 'unrelated && gh pr view 12 --comments'", false],
    ['gh pr view 12 --repo "o/r;echo --help" --comments', true],
    ["gh pr view 12 --repo 'o/r|echo --help' --comments", true],
    ['gh api repos/o/r/pulls/12/comments | Out-String', true],
    ['gh api repos/o/r/pulls/12/comments?per_page=100|Out-String', true],
    ['python skills/code-review/scripts/run_review.py;echo --help', true],
    ['echo --help;python skills/code-review/scripts/run_review.py', true],
    ['python skills/code-review/scripts/run_review.py --help;echo done', false],
  ]) {
    assert.equal(reviewResult({ tool_name: 'exec_command', tool_input: { cmd: command } }, defaultReviewPolicy), expected, command);
  }
});
test('N2: nested project shell observation resolves dirty paths from the Git root and excludes siblings', async t => {
  for (const mode of ['dirty', 'untracked', 'staged', 'sibling']) {
    const { root, cwd, send } = project(t, {}, true);
    const path = mode === 'untracked' ? 'new.txt' : 'README.md';
    if (mode !== 'sibling') put(cwd, path, 'before\n');
    else put(root, 'sibling.txt', 'before\n');
    if (mode === 'staged') git(cwd, ['add', path]);
    await send('UserPromptSubmit');
    const event = { tool_name: 'Bash', tool_input: { command: 'arbitrary-program' } };
    assert.deepEqual(await send('PreToolUse', event), {});
    const target = mode === 'sibling' ? resolve(root, 'sibling.txt') : resolve(cwd, path);
    put(cwd, target, 'after!\n');
    assert.equal(get(cwd, target), 'after!\n');
    await send('PostToolUse', event);
    const read = { tool_name: 'Read', tool_input: { file_path: path } };
    assert.deepEqual(await send('PreToolUse', read), {});
    const events = get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse);
    assert.equal(events.some(row => row.status === 'observed-edit'), mode !== 'sibling', mode);
    if (mode !== 'sibling') { assert.deepEqual(await recordTurn(cwd, 'session', 'turn', decision), decision); await send('PostToolUse', event); assert.deepEqual(await send('PreToolUse', read), {}); }
  }
});
test('F4: help and unrelated gh reads have no review intent', () => {
  for (const command of ['gh pr view --comments --help', 'gh api repos/o/r/pulls/12/comments --help', 'gh run view --log-failed --help', 'gh pr checks -h', 'python skills/code-review/scripts/run_review.py --help', 'py skills/code-review/scripts/run_review.py -h', 'gh pr view 12 --comments=false', 'gh api repos/o/r/issues/12/comments', 'echo "gh pr view --comments"', 'gh api -H "repos/o/r/pulls/12/comments" repos/o/r/issues/12/comments']) {
    assert.equal(reviewResult({ tool_name: 'Bash', tool_input: { command } }, defaultReviewPolicy), false, command);
  }
});
test('F5: 0.3.1 active state starts fresh and records the upgraded turn', async t => {
  const { cwd, send, edit, record, rows } = project(t); await send('UserPromptSubmit');
  const folder = resolve(cwd, '.geppetto/hook-state'), stateName = readdirSync(folder).find(name => /^review-turn-.*\.json$/.test(name));
  const state = JSON.parse(get(folder, stateName)); delete state.epoch; delete state.worktree;
  put(folder, stateName, state);
  // This is the public legacy decision representation, without the epoch/value/history envelope.
  const { createHash } = await import('node:crypto'); const hash = text => createHash('sha256').update(text).digest('hex');
  put(folder, `decision-${hash('session')}-${hash('turn')}.json`, decision);
  assert.ok(denied(await edit())); assert.equal(record(decision).status, 0);
  assert.deepEqual(await edit(), {}); assert.deepEqual(await send('Stop'), {});
  assert.equal(rows().length, 1); assert.equal(rows()[0].decisions.length, 1); assert.equal(rows()[0].requirements.changes, false);
});
test('decision blocks once before first edit, persists measurement and never adds a Stop block', async t => {
  const { send, edit, record, rows } = project(t); await send('UserPromptSubmit');
  const blocked = await edit(); assert.ok(denied(blocked)); assert.match(blocked.hookSpecificOutput.permissionDecisionReason, /--record-turn/);
  assert.equal(record(decision).status, 0); assert.deepEqual(await edit(), {});
  await Promise.all([send('Stop'), send('Stop')]); assert.equal(rows().length, 1); assert.equal(rows()[0].edited, true);
  assert.ok(Date.parse(rows()[0].requestedAt) < Date.parse(rows()[0].decidedAt)); assert.equal(rows()[0].addedSeconds, (Date.parse(rows()[0].decidedAt) - Date.parse(rows()[0].requestedAt)) / 1000);
});
test('bare Stop and edit-free turns never request or persist a decision', async t => {
  const { cwd, send } = project(t); assert.deepEqual(await send('Stop'), {}); await send('UserPromptSubmit');
  for (const [tool_name, tool_input] of [['Read', {}], ['Bash', { command: 'git diff --stat' }], ['exec_command', { cmd: 'Get-Content README.md' }]]) assert.deepEqual(await send('PreToolUse', { tool_name, tool_input }), {});
  assert.deepEqual(await send('Stop'), {}); assert.equal(existsSync(projectDataPath(cwd, 'turns.jsonl')), false);
});
test('native file writes gate, while shell reads and recording commands remain available', async t => {
  const { cwd, send } = project(t);
  const writes = [['Write', {}], ['MultiEdit', {}], ['functions.apply_patch', '*** Begin Patch'], ['mcp__filesystem__write_file', {}], ['mcp.filesystem.edit_file', {}]];
  for (const [tool_name, tool_input] of writes) {
    assert.ok(denied(await send('PreToolUse', { session_id: tool_name, tool_name, tool_input })), tool_name);
  }
  const events = get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.filter(row => row.hook === 'turnGate' && row.disposition === 'denied')
    .map(row => [row.sessionId, row.retry]), writes.map(([tool_name]) => [tool_name, false]));
  for (const command of ['node hook.mjs --record-turn - --session session', 'echo "x > y"', 'rg "Set-Content" .', 'rg "writeFileSync" .', 'gh run view 42 2>&1']) assert.deepEqual(await send('PreToolUse', { tool_name: 'Bash', tool_input: { command } }), {});
});

for (const [task_name, message] of [['review', 'Review and implement'], ['count', 'Count the files']])
test(`roleless native delegation uses the same turn and feedback checks for "${message}"`, async t => {
  const { cwd, send, edit, record } = project(t);
  await send('UserPromptSubmit');
  const spawn = { tool_name: 'spawn_agent', tool_use_id: 'native', tool_input: { task_name, message } };
  assert.equal(reviewResult(spawn, turnPolicy({})), false);
  assert.ok(denied(await send('PreToolUse', spawn)));
  assert.equal(record(decision).status, 0);
  assert.match((await send('PreToolUse', spawn)).hookSpecificOutput.additionalContext, /run_review\.py/);
  assert.deepEqual(await send('PostToolUse', spawn), {});
  const metrics = get(cwd, projectDataPath(cwd, 'metrics.jsonl')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(metrics.map(row => row.key), ['spawn_agent']);
  const wait = { tool_name: 'wait_agent', tool_response: { timed_out: true } };
  assert.deepEqual(await send('PostToolUse', wait), {});
  assert.deepEqual(await edit(), {});
  const result = await send('PostToolUse', { ...wait, tool_response: { timed_out: false } });
  assert.match(result.hookSpecificOutput.additionalContext, /Scope Checkpoint/);
  assert.ok(denied(await send('PreToolUse', spawn)));
});

test('implementation delegation requests a decision once per epoch and accepts the recorded decision', async t => {
  const { cwd, send, record } = project(t);
  const delegate = (turn_id, tool_name, role) => send('PreToolUse', {
    turn_id, tool_name, tool_input: { isolation: 'worktree', ...(role !== undefined && { role }) },
  });
  for (const [turn, tool, role] of [
    ['explicit', 'mcp__t3_code_direct__delegate_task', 'implementation'],
    ['implicit', 'mcp__t3_code__delegate_task', undefined],
    ['general', 't3-code.delegate_task', 'general'],
  ]) {
    await send('UserPromptSubmit', { turn_id: turn });
    assert.deepEqual(await delegate(turn, tool, 'research'), {});
    const advice = await delegate(turn, tool, 'review');
    assert.ok(!denied(advice));
    assert.match(advice.hookSpecificOutput.additionalContext, /run_review\.py/);
    const attempt = () => delegate(turn, tool, role);
    const deniedOnce = await attempt();
    assert.ok(denied(deniedOnce), tool);
    assert.match(deniedOnce.hookSpecificOutput.permissionDecisionReason, /--record-turn/);
    assert.deepEqual(await attempt(), {});
    const recorded = record(decision, 'session', turn);
    assert.equal(recorded.status, 0, recorded.stderr);
    assert.deepEqual(await attempt(), {});
  }
  const events = get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.filter(row => row.hook === 'turnGate' && row.operation === 'delegate')
    .map(row => row.disposition), Array.from({ length: 3 }, () => ['denied', 'unchecked', 'decision']).flat());
});

test('recognized shell writes require a turn decision even next to reads and compliance commands', async t => {
  const { send, record } = project(t);
  await send('UserPromptSubmit');
  const shell = command => send('PreToolUse', { tool_name: 'Bash', tool_input: { command } });
  const writes = [
    'echo title > README.md', 'Set-Content README.md title', 'sed -i s/a/b/ README.md',
    'python -c "open(\'README.md\',\'w\').write(\'title\')"',
    'node -e "require(\'fs\').writeFileSync(\'README.md\', \'title\')"',
    'gh run view 42 && echo title > README.md',
    'node hook.mjs --record-turn - --session session; Set-Content README.md title',
    'node hook.mjs --record-review --base HEAD | Tee-Object -FilePath README.md',
    'node signal.mjs "Observed a failure" && echo title >> README.md',
    'gh run view 42 >README.md',
    'echo title > README.md && gh run view 42',
  ];
  for (const command of writes) assert.ok(denied(await shell(command)), command);
  assert.equal(record(decision).status, 0);
  for (const command of writes) assert.deepEqual(await shell(command), {}, command);
});
test('null-device redirections stay read-only while real file redirections still gate', async t => {
  const { send, record } = project(t);
  await send('UserPromptSubmit');
  const shell = command => send('PreToolUse', { tool_name: 'Bash', tool_input: { command } });
  const reads = [
    'cat b 2>/dev/null | head',
    'gh issue view 1 2>/dev/null',
    'ls >/dev/null 2>&1',
    'ls 2>> /dev/null',
    'ls >| /dev/null',
    'dir 2>NUL',
    'dir > nul:',
    'ls 2>"/dev/null"',
    "ls >'/dev/null'",
    'dir 2>"NUL"',
    'Get-Content README.md 2>$null',
    'Get-Content README.md *> $null',
    '(Get-Content README.md 2>$null)',
    '&{Get-Content README.md 2>$null}',
  ];
  for (const command of reads) assert.deepEqual(await shell(command), {}, command);
  const writes = [
    'cat b 2>/dev/null > out.txt',
    'cat b > out.txt 2>/dev/null',
    'cat b 2>/dev/null>out.txt',
    'echo hi > /dev/null2',
    'echo hi > /dev/null/out',
    'echo hi > NUL.txt',
    'echo hi > $null_backup',
    "echo hi > '$null'",
    'echo hi > (Join-Path . out.txt)',
  ];
  for (const command of writes) assert.ok(denied(await shell(command)), command);
  assert.equal(record(decision).status, 0);
  for (const command of writes) assert.deepEqual(await shell(command), {}, command);
});
test('Claude Code PowerShell tool receives the same edit gate and review-result checks as Bash', async t => {
  const { send, record } = project(t);
  await send('UserPromptSubmit');
  const pwsh = command => send('PreToolUse', { tool_name: 'PowerShell', tool_input: { command } });
  for (const command of ['Get-Content README.md', 'git status', 'Get-Content README.md 2>$null']) {
    assert.deepEqual(await pwsh(command), {}, command);
  }
  const writes = [
    'Set-Content README.md title',
    'Set-Content README.md title 2>$null',
    'Add-Content README.md line',
    'Out-File README.md',
    'Remove-Item temp.txt',
    'echo title > README.md',
  ];
  for (const command of writes) assert.ok(denied(await pwsh(command)), command);
  assert.equal(record(decision).status, 0);
  for (const command of writes) assert.deepEqual(await pwsh(command), {}, command);
  assert.equal(reviewResult({ tool_name: 'PowerShell', tool_input: { command: 'gh pr view 12 --comments' } }, defaultReviewPolicy), true);
  assert.equal(reviewResult({ tool_name: 'PowerShell', tool_input: { command: 'gh run view 12 --log-failed' } }, defaultReviewPolicy), true);
  for (const legacyTool of ['^(Bash|exec_command|shell_command|shell)$', '^(Bash|exec_command|shell_command|shell|run_command)$']) {
    const upgraded = turnPolicy({ turnChecks: { rearmOn: [{ tool: legacyTool, gh: 'pr view', flags: ['--comments'] }] } });
    assert.equal(reviewResult({ tool_name: 'PowerShell', tool_input: { command: 'gh pr view 12 --comments' } }, upgraded), true, legacyTool);
  }
});
test('configuration generates questions, validation and custom skill instructions; empty checks stay quiet', async t => {
  const { cwd, home, send, edit, rows } = project(t, { turnChecks: [{ id: 'privacy', question: 'Does this edit expose private material?', skill: 'privacy-review' }] });
  const originalEnvironment = { ...process.env }; t.after(() => restoreEnv(originalEnvironment));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: resolve(home, '.codex') });
  const text = (await send('SessionStart')).hookSpecificOutput.additionalContext;
  assert.equal(get(home, '.geppetto/integrations.md').split('\n').find(line => line.startsWith('Project: ')), `Project: ${cwd.replaceAll('\\', '/')}`);
  assert.match(text, /Does this edit expose private material\?/); assert.match(text, /\$privacy-review/); assert.match(text, /"privacy":\{"applies":false\}/); assert.doesNotMatch(text, /\$requirements-blast-radius/);
  await send('UserPromptSubmit');
  const record = value => recordTurn(cwd, 'session', 'turn', value);
  await assert.rejects(() => record(decision), /Unexpected turn field: requirements/);
  await assert.rejects(() => record({ privacy: { applies: true, reason: 'none' } }), /privacy/);
  await record({ privacy: { applies: true, reason: 'The export includes account details.' } });
  assert.deepEqual(await edit(), {}); await send('Stop'); assert.equal(rows()[0].privacy.applies, true);
  const empty = project(t, { turnChecks: [], screen: { shareSource: false } }); assert.deepEqual(await empty.send('SessionStart'), {}); assert.deepEqual(await empty.edit(), {}); assert.deepEqual(await empty.send('Stop'), {});
});
test('invalid and duplicate check definitions fail at the configuration boundary', async t => {
  for (const turnChecks of [[{ id: 'x', question: '', skill: 'test' }], [{ id: 'review', question: 'Question?', skill: 'test' }], [{ id: 'x', question: 'Question?', skill: 'test' }, { id: 'x', question: 'Question?', skill: 'test' }], { checks: [], rearmOn: [{ tool: '[' }] }]) {
    const { cwd } = project(t, { turnChecks }); const result = invoke('audit.mjs', ['--json'], { cwd }); assert.notEqual(result.status, 0); assert.match(result.stderr, /turnChecks/);
  }
});
test('review results ask once for feedback and preserve the human decision', async t => {
  for (const [tool_name, command] of [['Bash', 'gh api repos/o/r/pulls/12/comments'], ['exec_command', 'gh api repos/o/r/pulls/12/reviews --paginate'], ['Bash', 'gh pr view 12 --comments'], ['Bash', 'python skills/code-review/scripts/run_review.py --base HEAD'], ['wait_agent', null], ['Bash', 'gh run view 12 --log-failed']]) {
    assert.equal(reviewResult({ tool_name, tool_input: command ? { command } : {} }, defaultReviewPolicy), true, command ?? tool_name);
  }
  const { cwd, send, edit, record, rows } = project(t);
  await send('UserPromptSubmit'); assert.equal(record(decision).status, 0);
  await edit();
  for (const command of ['gh api repos/o/r/issues/12/comments', 'gh pr view 12 --json body', 'echo "gh pr view --comments"', 'git diff', 'gh run view 12 --json conclusion']) {
    assert.equal(reviewResult({ tool_name: 'Bash', tool_input: { command } }, defaultReviewPolicy), false, command);
  }
  await send('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'gh pr view --comments --help' } });
  assert.equal(feedbackObserved(cwd), false);
  assert.deepEqual(await edit(), {});
  const event = { tool_name: 'Bash', tool_input: { command: 'gh pr view --repo=o/r --comments=true 12; echo --help' }, tool_use_id: 'review-result' };
  const context = (await send('PostToolUse', event)).hookSpecificOutput?.additionalContext;
  assert.match(context ?? '', /\$receive-work-feedback.*Scope Checkpoint.*Architecture Stop/);
  assert.ok(denied(await edit()));
  assert.equal(record({ feedback }).status, 0);
  assert.deepEqual(await send('PostToolUse', event), {});
  assert.deepEqual(await edit(), {}); await send('Stop');
  assert.deepEqual(rows()[0].decisions.map(row => row.decision.feedback), [decision.feedback, feedback]);
  const events = get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse);
  const results = events.filter(row => row.status === 'feedback-result');
  assert.equal(results.length, 1);
  assert.equal(results[0].injectedBytes, Buffer.byteLength(context));
  assert.equal(results[0].modelCalls, 0);
});

const t3Tool = (name, tool_input, fields = {}) => ({ tool_name: `mcp__t3_code__${name}`, tool_input, ...fields });
const launchReview = (id, fields = {}) => t3Tool('delegate_task', { role: 'review', mode: 'async', run_in_background: true }, {
  tool_use_id: id, tool_response: { taskId: id, childThreadId: `child-${id}` }, ...fields,
});
const feedback = { applies: true, on: 'Review found a missing transition.', action: 'Confirmed the failed transition at its owner.' };

test('only a completed tracked T3 wait rearms the review decision', async t => {
  const { send, edit, record } = project(t);
  await send('UserPromptSubmit');
  assert.equal(record(decision).status, 0);
  await send('PostToolUse', launchReview('one'));
  assert.equal(record({ feedback: { applies: false } }).status, 0);
  const wait = (threadId, status) => send('PostToolUse', {
    tool_name: 'mcp__t3_code_direct__t3_thread_wait', tool_input: { threadId },
    tool_response: { structuredContent: { threadId, status, timedOut: status === 'running' } },
  });
  const tool_name = 'mcp__t3_code_direct__t3_thread_wait';
  const custom = turnPolicy({ turnChecks: { rearmOn: [{ tool: '^' + tool_name + '$' }] } });
  assert.equal(reviewResult({ tool_name }, custom), true);
  assert.deepEqual(await wait('child-one', 'running'), {});
  assert.deepEqual(await wait('other', 'completed'), {});
  assert.deepEqual(await edit(), {});
  assert.match((await wait('child-one', 'completed')).hookSpecificOutput.additionalContext, /Scope Checkpoint/);
  assert.ok(denied(await edit()));
});

test('async delegated review survives a wakeup and asks once across edits and delegated follow-ups', async t => {
  const { cwd, send, edit, record } = project(t);
  const transcript = resolve(fixture(t), 'transcript.jsonl');
  put(cwd, transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: 'Fix the hook' } }) + '\n');
  await send('UserPromptSubmit', { transcript_path: transcript });
  assert.equal(record(decision).status, 0);
  const review = launchReview('one');
  assert.match((await send('PreToolUse', review)).hookSpecificOutput.additionalContext, /evidence directory/);
  assert.match((await send('PostToolUse', review)).hookSpecificOutput?.additionalContext ?? '', /\$receive-work-feedback/);
  put(cwd, transcript, get(cwd, transcript) + JSON.stringify({ type: 'user', entrypoint: 't3-code', promptSource: 'sdk',
    message: { role: 'user', content: '[T3 Code: the reviewer finished, not the user.]\n\nOne finding.' } }) + '\n');
  await send('UserPromptSubmit', { turn_id: 'wake', transcript_path: transcript });
  assert.deepEqual(await send('PreToolUse', t3Tool('delegate_task', { role: 'research' }, { turn_id: 'wake' })), {});
  assert.deepEqual(await send('PreToolUse', t3Tool('task_status', { taskId: 'one' }, { turn_id: 'wake' })), {});
  assert.deepEqual(await send('PostToolUse', review), {}, 'replayed delivery stays quiet');
  const retry = t3Tool('delegate_task', { role: 'implementation' }, { turn_id: 'wake' });
  const blocked = await send('PreToolUse', retry);
  assert.ok(denied(blocked));
  assert.match(blocked.hookSpecificOutput.permissionDecisionReason, /Scope Checkpoint.*\$geppetto-spec.*requirements\.screenRun/);
  assert.deepEqual(await send('PreToolUse', { ...retry, tool_input: {} }), {});
  assert.equal(record({ ...decision, feedback }, 'session', 'wake').status, 0, 'round one keeps the old schema');
  assert.deepEqual(await edit({ turn_id: 'wake' }), {});
});

test('a completed review asks again after the launch was assessed without findings', async t => {
  const { send, edit, record } = project(t);
  await send('UserPromptSubmit');
  assert.equal(record(decision).status, 0);
  await send('PostToolUse', launchReview('pending'));
  assert.ok(denied(await edit()));
  assert.equal(record({ feedback: { applies: false } }).status, 0);
  assert.deepEqual(await edit(), {});

  const result = t3Tool('task_status', { taskId: 'pending' }, {
    tool_use_id: 'completed-result', tool_response: { workState: 'result_available', latestTerminalStatus: 'completed' },
  });
  const context = (await send('PostToolUse', result)).hookSpecificOutput?.additionalContext ?? '';
  assert.match(context, /Scope Checkpoint/);
  assert.doesNotMatch(context, /Review round #2/);
  assert.ok(denied(await send('PreToolUse', t3Tool('delegate_task', { role: 'implementation' }))));
  assert.deepEqual(await edit(), {});
  assert.equal(record({ feedback }).status, 0);
  assert.deepEqual(await send('PostToolUse', result), {});
  assert.deepEqual(await edit(), {});
});

test('round two rejects a missing or invalid checkpoint and a genuine new unit resets the streak', async t => {
  const { cwd, send, edit, record } = project(t);
  await send('UserPromptSubmit'); assert.equal(record(decision).status, 0);
  await send('PostToolUse', launchReview('one'));
  assert.ok(denied(await send('PreToolUse', t3Tool('delegate_task', {}))));
  assert.equal(record({ feedback }).status, 0);

  const context = (await send('PostToolUse', launchReview('two'))).hookSpecificOutput?.additionalContext ?? '';
  assert.match(context, /#2.*Scope Checkpoint.*Architecture Stop/);
  const result = t3Tool('task_status', { taskId: 'two' }, { tool_use_id: 'result-two', tool_response: { workState: 'result_available', latestTerminalStatus: 'completed' } });
  assert.match((await send('PostToolUse', result)).hookSpecificOutput?.additionalContext ?? '', /#2/);
  const thread = t3Tool('t3_thread_read', { threadId: 'child-two' }, { tool_use_id: 'thread-two' });
  assert.match((await send('PostToolUse', thread)).hookSpecificOutput?.additionalContext ?? '', /#2/);
  const attempts = await Promise.all([edit(), send('PreToolUse', t3Tool('delegate_task', { role: 'review' }))]);
  const block = attempts.filter(denied);
  assert.equal(block.length, 1);
  assert.match(block[0].hookSpecificOutput.permissionDecisionReason, /#2.*local.*contract-gap.*architecture-stop.*unsupported/);
  assert.match(record({ feedback }).stderr, /feedback\.checkpoint/);
  assert.equal(record({ feedback: { ...feedback, checkpoint: 'bogus' } }).status, 2);
  assert.equal(record({ feedback: { ...feedback, checkpoint: 'architecture-stop' } }).status, 0);
  assert.equal(record({ feedback }).status, 2, 'a later write cannot erase the required checkpoint');
  assert.deepEqual(await edit(), {});
  const events = get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse);
  assert.ok(events.some(row => row.round === 2 && row.escalated === true && row.checkpoint === 'architecture-stop' && row.injectedBytes === 0));
  await send('UserPromptSubmit', { turn_id: 'next', prompt: 'Start a separate task' });
  assert.equal(record(decision, 'session', 'next').status, 0);
  const next = await send('PostToolUse', { ...launchReview('three'), turn_id: 'next' });
  assert.match(next.hookSpecificOutput?.additionalContext ?? '', /Scope Checkpoint/);
  assert.doesNotMatch(next.hookSpecificOutput.additionalContext, /#\d+/);
});

test('unrelated, failed and polling delegation calls do not start a review epoch', async t => {
  const { send, edit, record } = project(t);
  await send('UserPromptSubmit'); assert.equal(record(decision).status, 0);
  for (const event of [t3Tool('delegate_task', { role: 'research' }),
    launchReview('failed', { tool_error: 'Dispatch failed' }),
    t3Tool('task_status', { taskId: 'unrelated' }, { tool_response: { workState: 'working' } }),
    t3Tool('t3_thread_read', { threadId: 'unrelated' })]) {
    assert.deepEqual(await send('PostToolUse', event), {});
    assert.deepEqual(await edit(), {});
  }
});

test('one tool result can deliver review, native memory and learning context together', async t => {
  const bucketMemory = fixture(t);
  const { cwd, send } = project(t, {
    memory: { repo: bucketMemory, localPath: bucketMemory },
    hooks: { learnNudge: { minToolCalls: 1 } },
    turnChecks: { rearmOn: [{ tool: '^Write$' }] },
  });
  const memory = fixture(t);
  put(cwd, '.claude/settings.json', { autoMemoryDirectory: memory });
  const event = { tool_name: 'Write', tool_input: { file_path: resolve(memory, 'lesson.md') }, tool_use_id: 'context' };
  await send('UserPromptSubmit');
  await send('PreToolUse', event);
  const result = await send('PostToolUse', event);
  const context = result.hookSpecificOutput?.additionalContext ?? '';
  assert.match(context, /\$receive-work-feedback[^\n]*\nYou saved to native memory\.[^\n]*\n.*\$geppetto-learn/);
});
test('custom result matching asks for feedback after a continuation decision', async t => {
  const { cwd, send, edit, record } = project(t, { turnChecks: { rearmOn: [{ tool: '^Read$', command: '^review\\.json$' }] } });
  await send('UserPromptSubmit'); record({ continuation: true });
  await send('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'gh pr view --comments' } }); assert.deepEqual(await edit(), {});
  await send('PostToolUse', { tool_name: 'Read', tool_input: { command: 'review.json' } });
  assert.ok(denied(await edit()));
  assert.equal(record({ feedback: decision.feedback }).status, 0);
  assert.deepEqual(await edit(), {});
  const events = get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse);
  assert.equal(events.filter(row => row.status === 'feedback-result').length, 1);
});
test('concurrent Codex edits remain denied until a decision, and the next turn is gated', async t => {
  const { send, edit, record } = project(t); await send('UserPromptSubmit'); assert.equal((await Promise.all([edit(), edit()])).filter(denied).length, 2);
  assert.equal(record(decision).status, 0); assert.deepEqual(await edit(), {}); assert.deepEqual(await send('Stop'), {});
  await send('UserPromptSubmit', { turn_id: 'two' }); assert.ok(denied(await edit({ turn_id: 'two' })));
});
test('a review result before any decision still requires all configured checks', async t => {
  const { send, edit, record } = project(t); await send('UserPromptSubmit');
  await send('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'gh pr view --comments' } });
  const block = await edit(); assert.ok(denied(block)); assert.match(block.hookSpecificOutput.permissionDecisionReason, /requirements.*feedback.*frustration/);
  assert.equal(record({ feedback: { applies: false } }).status, 2); assert.equal(record(decision).status, 0); assert.deepEqual(await edit(), {});
});
test('audit reports delay and classified corrections only for immediate next messages in the same session', t => {
  const { cwd } = project(t);
  put(cwd, '.geppetto/turns.jsonl', [{ sessionId: 's', turnId: 'a', edited: true, addedSeconds: 2 }, { sessionId: 's', turnId: 'b', previousTurnId: 'a', edited: true, addedSeconds: 6, userCorrection: true }, { sessionId: 's', turnId: 'd', previousTurnId: 'c', userCorrection: true }, { sessionId: 'other', turnId: 'x', previousTurnId: 'b', userCorrection: false }].map(JSON.stringify).join('\n') + '\n');
  const result = invoke('audit.mjs', ['--json'], { cwd }); assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout).turnChecks; assert.equal(report.medianAddedSeconds, 4); assert.equal(report.editedTurns, 2); assert.equal(report.correctedNextMessage, 1); assert.equal(report.classifiedNextMessages, 1); assert.equal(report.unclassifiedNextMessages, 1);
  assert.match(invoke('audit.mjs', [], { cwd }).stdout, /median.*4.*s.*1\/1/i);
});

test('a declared pending foundation blocks repeated edits until its decision is recorded', async t => {
  const { cwd, send, edit, record } = project(t);
  const pending = { ...decision, requirements: { changes: true, what: 'Define a persistent record schema', foundation: 'pending' } };
  await send('UserPromptSubmit');
  assert.equal(record(pending).status, 0);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await edit();
    assert.ok(denied(result));
    assert.match(result.hookSpecificOutput.permissionDecisionReason, /geppetto-spec/);
  }
  assert.equal(record(decision).status, 2);
  assert.equal(record({ ...pending, requirements: { changes: true, what: pending.requirements.what } }).status, 2);
  assert.equal(record({ ...pending, requirements: { ...pending.requirements, foundation: "docs/system-map.md" } }).status, 2);
  const adr = 'docs/adr/001-record-format.md';
  const approvedDecision = [
    '# Record format',
    '## Subject', pending.requirements.what,
    '## Approval', 'The user chose JSON in the design turn after comparing both options.',
    '## Decision', 'Use versioned JSON records.',
    '## Alternatives',
    '### JSON', '- Pros: Readable with existing tools.', '- Cons: Needs one writer.', '- Risks: Interrupted writes require atomic replacement.',
    '### SQLite', '- Pros: Coordinates writers.', '- Cons: Requires SQL tooling.', '- Risks: Migration locks can delay other readers.',
    '## Assumption', 'Concurrent edits remain confined to one process.',
    '## Inspectability', 'Log rejected writes and count concurrently active writers.',
  ].join('\n');
  const approval = { ...pending, requirements: { ...pending.requirements, foundation: { adr, approvedDecision } } };
  assert.equal(record(approval).status, 0);
  assert.equal(record(approval).status, 0);
  assert.equal(record({ ...approval, requirements: { ...approval.requirements, foundation: { adr, approvedDecision: 'Different decision' } } }).status, 2);
  const conflictingDecision = approvedDecision.replace('Use versioned JSON records.', 'Use versioned SQLite records.');
  const conflict = record({ ...approval, requirements: { ...approval.requirements, foundation: { adr, approvedDecision: conflictingDecision } } });
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /ADR path already contains another decision/);
  assert.equal(get(cwd, adr).trim(), approvedDecision);
  assert.ok(!denied(await edit()));
  await send('UserPromptSubmit', { turn_id: 'local' });
  assert.equal(record(decision, 'session', 'local').status, 0);
  assert.ok(!denied(await edit({ turn_id: 'local' })));
});

test('a pending decision cannot be cleared by a placeholder or unrelated ADR', async t => {
  const { cwd, send, edit, record } = project(t);
  const pending = { ...decision, requirements: { changes: true, what: 'Define a persistent record schema', foundation: 'pending' } };
  await send('UserPromptSubmit');
  assert.equal(record(pending).status, 0);
  const adr = 'docs/adr/001-record-format.md';
  assert.equal(record({ ...pending, requirements: { ...pending.requirements, foundation: { adr, approvedDecision: 'for now' } } }).status, 2);
  put(cwd, adr, '# Another choice\nUse local cache.');
  assert.equal(record({ ...pending, requirements: { ...pending.requirements, foundation: adr } }).status, 2);
  assert.ok(denied(await edit()));
});


test('a scoped pending foundation blocks its own paths and permits a known unrelated edit', async t => {
  const { cwd, send, edit, record } = project(t);
  await send('UserPromptSubmit');
  assert.equal(record({ ...decision, requirements: { changes: true, what: 'Define stored records',
    foundation: { pending: ['src/records/**'] } } }).status, 0);
  assert.ok(!denied(await edit({ tool_input: { file_path: 'README.md' } })));
  assert.ok(!denied(await edit({ tool_name: 'move_file', tool_input: { source: 'README.md', destination: 'docs/readme.md' } })));
  assert.ok(denied(await edit({ tool_name: 'move_file', tool_input: { source: 'README.md', destination: 'src/records/readme.md' } })));
  assert.ok(denied(await edit({ tool_input: { file_path: 'src/records/store.mjs' } })));
  assert.ok(denied(await edit({ tool_name: 'apply_patch', tool_input: {} })));
  const delegation = { tool_name: 'delegate_task', tool_input: { role: 'implementation', isolation: 'worktree' } };
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await send('PreToolUse', delegation);
    assert.ok(denied(result));
    assert.match(result.hookSpecificOutput.permissionDecisionReason, /Resolve the foundation/);
  }
  put(cwd, 'src/records/store.mjs', 'export const records = [];');
  await send('PostToolUse', { tool_name: 'exec_command', tool_input: { command: 'opaque tool' } });
  const rows = get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse);
  assert.equal(rows.findLast(row => row.status === 'observed-edit').disposition, 'unchecked');
  const script = fileURLToPath(new URL('../skills/geppetto-adopt/scripts/hook.mjs', import.meta.url)).replaceAll('\\', '/');
  const recordCommand = 'node "' + script + '" --record-turn \'{}\' --session "session" --turn "turn"';
  assert.ok(!denied(await edit({ tool_name: 'exec_command', tool_input: { command: recordCommand } })));
  assert.ok(!denied(await edit({ tool_name: 'exec_command', tool_input: { command: recordCommand.replace(' --turn "turn"', '') } })));
  assert.ok(!denied(await edit({ tool_name: 'exec_command', tool_input: { command: recordCommand + '; Write-Output later' } })));
});

test('hook-feedback-reblock: reads and compliance commands remain available after a shell edit', async t => {
  const { cwd, send, edit, record } = project(t);
  await send('UserPromptSubmit');
  put(cwd, 'README.md', 'Changed by an opaque command.');
  await send('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'opaque-program' } });
  for (const tool_name of ['Read', 'Grep', 'Glob', 'mcp__github__pull_request_read', 'mcp__t3_code__t3_thread_read']) {
    assert.ok(!denied(await send('PreToolUse', {tool_name, tool_input: {}})), tool_name);
  }
  const hook = fileURLToPath(new URL('../skills/geppetto-adopt/scripts/hook.mjs', import.meta.url)).replaceAll('\\', '/');
  const signal = hook.replace('hook.mjs', 'signal.mjs');
  for (const command of [
    'gh run view 42 --log-failed',
    `node "${hook}" --record-turn '${JSON.stringify(decision)}' --session session`,
    `node "${hook}" --record-review --base HEAD --outcome not-mine --session session --reason "External change"`,
    `node "${signal}" "Observed a false positive" --key hook-feedback-reblock --session session --category workflow`,
  ]) assert.ok(!denied(await send('PreToolUse', { tool_name: 'Bash', tool_input: { command } })), command);
  assert.ok(denied(await edit()));
  assert.equal(record(decision).status, 0);
  for (const [tool_name, tool_input] of [
    ['Bash', { command: 'gh run view 42 --log-failed' }], ['wait_agent', {}],
  ]) {
    await send('PostToolUse', { tool_name, tool_input });
    assert.ok(denied(await edit()), tool_name);
    assert.equal(record({ feedback: decision.feedback }).status, 0);
    assert.deepEqual(await edit(), {});
  }
  await send('PostToolUse', { tool_name: 'mcp__github__pull_request_read', tool_input: {} });
  assert.deepEqual(await edit(), {});
});

test('external writes bypass the edit gate while mixed patches are gated', async t => {
  const { cwd, send, edit, record } = project(t, { screen: { shareSource: false } });
  const outside = resolve(fixture(t), 'brief.md');
  const write = path => send('PreToolUse', { tool_name: 'Write', tool_input: { file_path: path } });
  const patch = paths => send('PreToolUse', { tool_name: 'apply_patch', tool_input: { input: paths.map(path => '*** Update File: ' + path).join('\n') } });
  await send('UserPromptSubmit');
  assert.ok(!denied(await write(outside)));
  assert.ok(!denied(await write('../brief.md')));
  assert.ok(!denied(await patch([outside])));
  assert.ok(denied(await patch([outside, 'README.md'])));
  if (process.platform === 'win32') assert.ok(denied(await write(resolve(cwd, 'README.md').toUpperCase())));
  assert.ok(denied(await edit()));
  const pending = { ...decision, requirements: { changes: true, what: 'Define stored records', foundation: 'pending' } };
  assert.equal(record(pending).status, 0);
  assert.ok(!denied(await write(outside)));
  assert.ok(denied(await edit()));
});

test('both the link entry and the resolved write destination can put an edit inside the project', async t => {
  const { cwd, send } = project(t);
  const outside = fixture(t);
  const inbound = resolve(outside, 'inbound');
  const outbound = resolve(cwd, 'outbound');
  const indexedPath = 'outbound/notes.md';
  put(cwd, indexedPath, 'Indexed file.\n');
  git(cwd, ['add', '--', indexedPath]);
  // Git still lists this indexed path after its parent becomes a link.
  unlinkSync(resolve(cwd, indexedPath));
  rmdirSync(outbound);
  put(outside, 'notes.md', 'External file.\n');
  const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(cwd, inbound, directoryLink);
  symlinkSync(outside, outbound, directoryLink);
  await send('UserPromptSubmit');
  const write = path => send('PreToolUse', { tool_name: 'Write', tool_input: { path } });
  const remove = path => send('PreToolUse', { tool_name: 'delete_file', tool_input: { path } });

  assert.ok(denied(await remove(outbound)), 'removing a link modifies its in-project directory entry');
  assert.ok(denied(await write(resolve(inbound, 'new.mjs'))), 'creating a child through an incoming link modifies the project');
  assert.deepEqual(await write(resolve(outside, 'external.mjs')), {});
  const dangling = resolve(outside, 'dangling');
  try {
    symlinkSync(resolve(inbound, 'missing.mjs'), dangling, 'file');
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code)) throw error;
    t.diagnostic('Windows denied creation of file symlinks. Directory-junction assertions ran.');
    return;
  }
  assert.ok(denied(await write(dangling)), 'the missing file behind a dangling link belongs to the project');
});
