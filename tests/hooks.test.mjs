import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fixture, put, invoke, config, scripts } from './helpers.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { handleEvent } from '../skills/geppetto-adopt/scripts/hook.mjs';
import { run } from '../skills/geppetto-adopt/scripts/common.mjs';

const hook = (cwd, tool_name, tool_input) => invoke('hook.mjs', [], { cwd, input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd, tool_name, tool_input }) });
test('PR feedback skips a FIFO without waiting for a writer', { skip: process.platform === 'win32' }, t => {
  const cwd = fixture(t);
  put(cwd, '.geppetto/config.json', config());
  execFileSync('mkfifo', ['body'], { cwd });
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', cwd, tool_name: 'Bash', tool_input: { command: 'gh pr create -F body' } });
  const result = spawnSync(process.execPath, [resolve(scripts, 'hook.mjs')], { cwd, input, timeout: 5000, encoding: 'utf8' });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stdout, /PR body file could not be checked/);
});

test('PR-creation feedback runs gate-sections over literal bodies and body files without executing commands', t => {
  const cwd = fixture(t); put(cwd, '.geppetto/config.json', config()); put(cwd, 'body.md', '## Observability\nLogs');
  let r = hook(cwd, 'Bash', { command: 'gh pr create --body-file body.md' }); assert.equal(r.status, 0, r.stderr); assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /sections pass/);
  r = hook(cwd, 'Bash', { command: "gh pr create --body '## Summary'" }); assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /Missing section: Observability/);
  r = hook(cwd, 'Bash', { command: "gh pr create --body '## Observability\n$(touch owned)'" }); assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /sections pass/);
  r = hook(cwd, 'Bash', { command: 'gh pr create --fill' }); assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /provide --body-file/);
  r = hook(cwd, 'Bash', { command: "cd . && gh pr create --body='## Observability\nLogs'" }); assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /sections pass/);
});

test('PR feedback skips searches, quoted examples, patches and previews', async t => {
  const cwd = fixture(t), runCommand = t.mock.fn(() => ({ status: 1 }));
  const feedback = async (tool_name, tool_input) =>
    (await handleEvent({ cwd, tool_name, tool_input }, { runCommand })).hookSpecificOutput?.additionalContext;
  for (const command of ["rg 'gh pr create'", "git grep 'git push'", "Write-Output 'git push'", 'echo "gh pr create"',
    'git push --dry-run', 'git push -n', 'git push --help', 'gh pr create -h', 'gh pr create --dry-run', 'gh pr create -R owner/other']) {
    assert.equal(await feedback('PowerShell', { command }), undefined, command);
  }
  assert.equal(await feedback('apply_patch', 'git push\n gh pr create'), undefined);
  assert.equal(runCommand.mock.callCount(), 0);
  assert.match(await feedback('Bash', { command: 'echo "gh pr create"; git -C other push origin main' }), /current PR body is unavailable/);
  assert.deepEqual(runCommand.mock.calls.map(call => call.arguments), [['gh', ['pr', 'view', '--json', 'body'], { cwd: resolve(cwd, 'other') }]]);
});

test('pre-push fetches the current PR and passes its body through the real section gate', async t => {
  const cwd = fixture(t); put(cwd, '.geppetto/config.json', config());
  for (const [body, expected] of [['## Summary\nChange', /Missing section: Observability/], ['## Observability\nFailures are logged.', /sections pass/]]) {
    const calls = [];
    const runCommand = (command, args, options) => {
      if (command === 'gh') { calls.push(args); return { status: 0, stdout: JSON.stringify({ body }) }; }
      return run(command, args, options);
    };
    const result = await handleEvent({ tool_name: 'Bash', tool_input: { command: 'git push' }, cwd }, { runCommand });
    assert.match(result.hookSpecificOutput.additionalContext, expected); assert.deepEqual(calls, [['pr', 'view', '--json', 'body']]);
  }
});

test('CI event adapter rechecks edited PR bodies as inert stdin and rejects missing or empty bodies', t => {
  const cwd = fixture(t); put(cwd, '.geppetto/config.json', config()); put(cwd, 'event.json', { action: 'edited', pull_request: { body: '## Observability\n${{ secrets.TOKEN }} $(touch owned)' } });
  let r = invoke('pr-event.mjs', ['--event', 'event.json'], { cwd }); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /Sections OK/);
  put(cwd, 'event.json', { action: 'edited', pull_request: { body: null } }); r = invoke('pr-event.mjs', ['--event', 'event.json'], { cwd }); assert.equal(r.status, 1); assert.match(r.stderr, /Missing section/);
  put(cwd, 'event.json', {}); assert.equal(invoke('pr-event.mjs', ['--event', 'event.json'], { cwd }).status, 1);
  assert.equal(invoke('pr-event.mjs', [], { cwd, env: { GITHUB_EVENT_PATH: '' } }).status, 2);
});
