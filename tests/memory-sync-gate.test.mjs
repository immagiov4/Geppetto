import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, realpathSync, renameSync, statSync, utimesSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { handleEvent, recordTurn } from '../skills/geppetto-adopt/scripts/hook.mjs';
import { projectDataPath } from '../skills/geppetto-adopt/scripts/project-records.mjs';
import { config, fixture, get, git, invoke, put } from './helpers.mjs';

function setup(t, { upstream = false, turnId = 'turn-one', adopted = false } = {}) {
  const home = fixture(t), cwd = fixture(t), memory = fixture(t);
  const remote = upstream ? fixture(t) : undefined;
  const checked = (root, ...args) => {
    const result = git(root, args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = (root = memory) => {
    checked(root, 'add', '--all');
    checked(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '-qm', 'Save fixture memory', '-m', 'Memory-Event: save');
  };
  checked(memory, 'init', '-qb', 'main');
  put(memory, 'tracked.md', 'original\n');
  commit();
  if (remote) {
    checked(remote, 'init', '--bare', '-qb', 'main');
    checked(memory, 'remote', 'add', 'origin', remote);
    checked(memory, 'push', '-u', 'origin', 'main');
  }
  put(home, '.geppetto/config.json', { memory: { repo: remote ?? memory, localPath: memory } });
  put(cwd, '.geppetto/config.json', { ...config(), hooks: { learnNudge: { enabled: false } } });
  if (adopted) {
    checked(cwd, 'init', '-qb', 'main');
    commit(cwd);
  }

  const send = (hook_event_name, extra) => handleEvent({
    cwd, session_id: 'memory-sync-session', turn_id: turnId, hook_event_name, ...extra,
  }, { home });
  const writeEvent = (path, tool_name = 'Write') => send('PostToolUse', {
    tool_name, tool_input: { file_path: resolve(memory, path) },
  });
  const records = () => get(cwd, projectDataPath(cwd, 'hook-events.jsonl')).trim().split('\n').map(JSON.parse)
    .filter(row => row.hook === 'memorySyncGate');
  return {
    cwd, home, checked, memory, send, writeEvent, commit, records, git: (...args) => checked(memory, ...args),
    push: () => checked(memory, 'push'),
  };
}

test('a native bucket write names the exact checkout and path, reminds once and blocks Stop once', async t => {
  const { memory, send, writeEvent, records } = setup(t, { upstream: true });
  await send('UserPromptSubmit');
  put(memory, '.git/fixture', 'internal');
  assert.deepEqual(await writeEvent('.git/fixture'), {});
  const path = 'new note ü.md';
  put(memory, path, 'durable lesson');
  const reminder = (await writeEvent(path)).hookSpecificOutput?.additionalContext;
  assert.ok(reminder?.includes(memory));
  assert.match(reminder, /commit only your own paths.*Memory-Event: save\|refactor\|remove.*push/);
  put(memory, 'other.md', 'another lesson');
  assert.deepEqual(await writeEvent('other.md'), {});
  const result = await send('Stop');
  assert.equal(result.decision, 'block');
  assert.ok(result.reason.includes(memory));
  assert.ok(result.reason.includes(path));
  assert.ok(result.reason.includes('other.md'));
  assert.match(result.reason, /Memory-Event: save\|refactor\|remove.*git push/s);
  assert.deepEqual(await send('Stop'), {});
  assert.deepEqual(await send('Stop', { stop_hook_active: true }), {});
  const stops = records();
  assert.deepEqual(stops.map(row => [row.status, row.dirtyCount, row.unpushedCount, row.modelCalls]),
    [['block', 2, 0, 0], ['second-stop', 2, 0, 0], ['second-stop', 2, 0, 0]]);
  assert.ok(stops.every(row => row.turnId === 'turn-one' && !JSON.stringify(row).includes(path)));
});

test('a shell write blocks even when the first event is PreToolUse and a retry is already active', async t => {
  const { memory, send, records } = setup(t);
  const shell = { tool_name: 'Bash', tool_input: { command: 'write tracked.md' } };
  await send('PreToolUse', shell);
  put(memory, 'tracked.md', 'edited by the shell\n');
  await send('PostToolUse', shell);
  assert.deepEqual(await send('Stop', { stop_hook_active: true }), {});
  const result = await send('Stop');
  assert.equal(result.decision, 'block');
  assert.match(result.reason, /tracked\.md/);
  assert.deepEqual(await send('Stop'), {});
  assert.deepEqual(records().map(row => row.status), ['second-stop', 'block', 'second-stop']);
});

test('the first PostToolUse attributes the reported dirty path to the turn', async t => {
  const { memory, send, writeEvent, records } = setup(t);
  put(memory, 'pre-existing.md', 'unrelated pre-existing edit');
  put(memory, 'tracked.md', 'written before the first hook event');
  assert.match((await writeEvent('tracked.md')).hookSpecificOutput?.additionalContext ?? '', /You edited bucket memory/);
  const result = await send('Stop');
  assert.equal(result.decision, 'block');
  assert.match(result.reason, /tracked\.md/);
  assert.doesNotMatch(result.reason, /pre-existing\.md/);
  assert.deepEqual(records().map(row => [row.status, row.dirtyCount]), [['block', 1]]);
});

test('a namespaced MCP write is reported as a native bucket write', async t => {
  const { memory, send, writeEvent } = setup(t);
  await send('UserPromptSubmit');
  put(memory, 'tracked.md', 'written with a namespaced tool');
  assert.match((await writeEvent('tracked.md', 'mcp__filesystem__write_file')).hookSpecificOutput?.additionalContext ?? '',
    /You edited bucket memory/);
  assert.equal((await send('Stop')).decision, 'block');
});

test('the gate counts new unpublished commits and clears after a push', async t => {
  const { memory, send, commit, push, records } = setup(t, { upstream: true });
  put(memory, 'before.md', 'earlier pending commit');
  commit();
  await send('UserPromptSubmit');
  put(memory, 'tracked.md', 'current turn\n');
  commit();
  const result = await send('Stop');
  assert.equal(result.decision, 'block');
  assert.match(result.reason, /1 unpushed commit\b.*git push/s);
  push();
  assert.deepEqual(await send('Stop', { stop_hook_active: true }), {});
  assert.deepEqual(records().map(row => [row.status, row.dirtyCount, row.unpushedCount]),
    [['block', 0, 1], ['clean', 0, 0]]);
});

test('a local-only memory repo requires a commit and passes afterwards', async t => {
  const { memory, send, commit, records, git } = setup(t, { turnId: null });
  git('branch', 'local-base');
  git('branch', '--set-upstream-to=local-base', 'main');
  await send('UserPromptSubmit');
  put(memory, 'tracked.md', 'local note\n');
  const result = await send('Stop');
  assert.equal(result.decision, 'block');
  assert.doesNotMatch(result.reason, /git push/);
  commit();
  assert.deepEqual(await send('Stop', { stop_hook_active: true }), {});
  assert.deepEqual(records().map(row => row.status), ['block', 'no-remote']);
});

for (const remote of ['origin', 'publish']) {
  test(`the gate counts and clears commits on ${remote} without upstream tracking`, async t => {
    const { memory, send, commit, git, records } = setup(t, { upstream: true });
    git('branch', '--unset-upstream');
    if (remote !== 'origin') {
      git('remote', 'rename', 'origin', remote);
      git('remote', 'add', 'origin', fixture(t));
      git('config', 'branch.main.pushRemote', remote);
    }
    await send('UserPromptSubmit');
    put(memory, 'tracked.md', 'current turn without a tracking upstream');
    commit();
    if (remote !== 'origin') git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const stopped = await send('Stop');
    assert.equal(stopped.decision, 'block');
    assert.match(stopped.reason, /1 unpushed commit\b/);
    git('push', remote, 'main');
    assert.deepEqual(await send('Stop', { stop_hook_active: true }), {});
    assert.deepEqual(records().map(row => [row.status, row.unpushedCount]), [['block', 1], ['clean', 0]]);
  });
}

test('switching to an existing branch with unpublished commits does not attribute them to the new turn', async t => {
  const { memory, send, commit, records, git } = setup(t, { upstream: true });
  git('checkout', '-qb', 'pending', '--track', 'origin/main');
  put(memory, 'before.md', 'earlier pending commit');
  commit();
  git('checkout', '-q', 'main');
  await send('UserPromptSubmit');
  git('checkout', '-q', 'pending');
  assert.deepEqual(await send('Stop'), {});
  assert.deepEqual(records().map(row => [row.status, row.unpushedCount]), [['clean', 0]]);
});

test('an unchanged dirty file and earlier unpublished commit pass untouched', async t => {
  const { memory, send, commit, records } = setup(t, { upstream: true });
  put(memory, 'before.md', 'pending before this turn');
  commit();
  put(memory, 'tracked.md', 'pre-existing edit\n');
  assert.deepEqual(await send('UserPromptSubmit'), {});
  assert.deepEqual(await send('Stop'), {});
  assert.equal(get(memory, 'tracked.md'), 'pre-existing edit\n');
  assert.deepEqual(records().map(row => [row.status, row.dirtyCount, row.unpushedCount]), [['clean', 0, 0]]);
});

test('a same-status shell change to an already-dirty file survives steering and blocks', async t => {
  const { memory, send } = setup(t);
  put(memory, 'tracked.md', 'old change\n');
  put(memory, 'pre-existing.md', 'unrelated');
  await send('UserPromptSubmit');
  put(memory, 'tracked.md', 'new change\n');
  await send('UserPromptSubmit', { steering: true });
  const result = await send('Stop');
  assert.equal(result.decision, 'block');
  assert.match(result.reason, /tracked\.md/);
  assert.doesNotMatch(result.reason, /pre-existing\.md/);
});

test('a Git failure after the baseline is logged and Stop fails open', async t => {
  const { memory, send, records } = setup(t, { upstream: true });
  await send('UserPromptSubmit');
  renameSync(resolve(memory, '.git'), resolve(memory, '.git-moved'));
  assert.deepEqual(await send('Stop'), {});
  assert.deepEqual(records().map(row => [row.status, row.modelCalls]), [['error', 0]]);
});

test('a memory block defers the adopted project turn journal until Stop can finish', async t => {
  const { cwd, memory, send, commit } = setup(t, { adopted: true });
  await send('UserPromptSubmit');
  await recordTurn(cwd, 'memory-sync-session', 'turn-one', {
    requirements: { changes: false }, feedback: { applies: false }, frustration: { applies: false },
  });
  put(memory, 'tracked.md', 'current turn\n');
  const turns = projectDataPath(cwd, 'turns.jsonl');
  assert.equal((await send('Stop')).decision, 'block');
  assert.equal(existsSync(turns), false);
  commit();
  assert.deepEqual(await send('Stop', { stop_hook_active: true }), {});
  assert.equal(get(cwd, turns).trim().split('\n').map(JSON.parse).at(-1).turnId, 'turn-one');
});

function unadopted(t) {
  const { home, memory, checked, commit } = setup(t);
  const send = (cwd, hook_event_name, extra) => {
    const input = JSON.stringify({ cwd, session_id: 'same', turn_id: 'same', hook_event_name, ...extra });
    const result = invoke('hook.mjs', [], { cwd, home, input });
    assert.equal(result.status, 0, result.stderr);
    if (hook_event_name === 'PreToolUse') assert.match(result.stderr, /needs tool_name and tool_input/);
    else assert.equal(result.stderr, '');
    return JSON.parse(result.stdout);
  };
  const begin = cwd => {
    send(cwd, 'UserPromptSubmit');
    send(cwd, 'PostToolUse', { tool_name: 'Read', tool_input: { file_path: resolve(memory, 'tracked.md') } });
  };
  const edit = (cwd, path) => {
    put(memory, path, 'changed');
    const result = send(cwd, 'PostToolUse', { tool_name: 'Write', tool_input: { file_path: resolve(memory, path) } });
    assert.match(result.hookSpecificOutput?.additionalContext ?? '', /You edited bucket memory/);
  };
  const repo = () => {
    const cwd = fixture(t);
    checked(cwd, 'init', '-qb', 'main');
    put(cwd, 'README.md', 'test');
    commit(cwd);
    return cwd;
  };
  return { home, checked, repo, begin, edit, send };
}

test('overlapping unadopted worktrees isolate memory baselines, reminders and hook error markers', t => {
  const { checked, repo, begin, edit, send } = unadopted(t);
  const main = repo(), other = fixture(t);
  checked(main, 'worktree', 'add', '--detach', other);
  begin(main);
  edit(main, 'first.md');
  begin(other);
  edit(other, 'second.md');
  for (const cwd of [main, other]) {
    send(cwd, 'PreToolUse'); // Missing tool data exercises recovery.
    const stop = send(cwd, 'Stop');
    assert.equal(stop.decision, 'block');
    assert.match(stop.reason, /second\.md/);
    assert.equal(stop.reason.includes('first.md'), cwd === main);
    assert.equal(existsSync(resolve(cwd, '.geppetto')), false);
    assert.equal(checked(cwd, 'status', '--porcelain'), '');
    const state = resolve(cwd, checked(cwd, 'rev-parse', '--git-dir'), 'geppetto/hook-state');
    assert.ok(readdirSync(state).some(name => name.endsWith('.error')));
  }
  const events = get(main, '.git/geppetto/hook-events.jsonl').trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.filter(row => row.hook === 'completion' && row.status === 'error').map(row => row.worktree), [main, other]);
  assert.deepEqual(get(main, '.git/geppetto/reads.jsonl').trim().split('\n').map(row => JSON.parse(row).worktree), [main, other]);
});

test('unadopted scratch keeps state and journals in home, pruning only stale ephemeral directories', t => {
  const { home, begin, edit, send } = unadopted(t);
  const cwd = resolve(home, 'scratch'), ephemeral = resolve(home, '.geppetto/ephemeral');
  put(cwd, 'file.txt', 'test');
  const stale = 'a'.repeat(24), recent = 'b'.repeat(24);
  for (const name of [stale, recent, 'unrelated']) put(ephemeral, name + '/hook-state/note', 'test');
  for (const name of [stale, 'unrelated']) utimesSync(resolve(ephemeral, name), 1, 1);
  begin(cwd);
  edit(cwd, 'scratch.md');
  assert.match(send(cwd, 'Stop').reason, /scratch\.md/);
  assert.equal(existsSync(resolve(cwd, '.geppetto')), false);
  const canonical = realpathSync.native(cwd).replace(/^[A-Z]:/, drive => drive.toLowerCase());
  const { dev, ino, birthtimeNs } = statSync(cwd, { bigint: true });
  const directory = resolve(ephemeral, createHash('sha256').update([dev, ino || canonical, birthtimeNs].join('\0')).digest('hex').slice(0, 24));
  assert.equal(JSON.parse(get(directory, 'reads.jsonl')).kind, 'memory');
  assert.equal(JSON.parse(get(directory, 'hook-events.jsonl')).status, 'block');
  const files = readdirSync(resolve(directory, 'hook-state'), { recursive: true });
  assert.ok(files.some(name => name.endsWith('native-turn.json')));
  assert.ok(files.some(name => name.includes('memory-sync-') && name.endsWith('.blocked')));
  assert.equal(existsSync(resolve(ephemeral, stale)), false);
  for (const name of [recent, 'unrelated']) assert.equal(get(ephemeral, name + '/hook-state/note'), 'test');
});

test('adoption mid-turn skips the missing memory baseline and preserves existing local files', t => {
  const { repo, begin, edit, send } = unadopted(t);
  const cwd = repo();
  put(cwd, '.geppetto/notes', 'keep');
  begin(cwd);
  edit(cwd, 'pending.md');
  assert.deepEqual(readdirSync(resolve(cwd, '.geppetto')), ['notes']);
  put(cwd, '.geppetto/config.json', config());
  assert.equal(send(cwd, 'Stop').decision, undefined);
  const events = get(cwd, '.git/geppetto/hook-events.jsonl').trim().split('\n').map(JSON.parse);
  assert.equal(events.find(row => row.hook === 'memorySyncGate').status, 'skipped');
  assert.equal(get(cwd, '.geppetto/notes'), 'keep');
});
