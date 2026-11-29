import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { repo, fixture, invoke } from './helpers.mjs';

const read = path => JSON.parse(readFileSync(resolve(repo, path), 'utf8'));
test('both catalogs locate the same plugin and Codex component paths resolve from the package root', () => {
  const claude = read('.claude-plugin/plugin.json'); const codex = read('.codex-plugin/plugin.json'); const antigravity = read('plugin.json');
  const ccatalog = read('.claude-plugin/marketplace.json'); const catalog = read('.agents/plugins/marketplace.json');
  assert.equal(claude.name, codex.name); assert.equal(claude.version, codex.version); assert.equal(read('package.json').version, claude.version);
  assert.equal(antigravity.name, claude.name); assert.equal(antigravity.version, claude.version);
  assert.equal(existsSync(resolve(repo, 'hooks.json')), true);
  assert.equal(ccatalog.plugins[0].name, claude.name); assert.equal(resolve(repo, ccatalog.plugins[0].source), repo);
  assert.equal(catalog.plugins[0].name, codex.name); assert.equal(catalog.plugins[0].source.source, 'local'); assert.equal(resolve(repo, catalog.plugins[0].source.path), repo);
  assert.equal(ccatalog.plugins[0].version, claude.version); assert.equal(catalog.plugins[0].version, codex.version);
  assert.deepEqual(catalog.plugins[0].policy, { installation: 'AVAILABLE', authentication: 'ON_INSTALL' });
  for (const path of [codex.skills, codex.hooks]) { assert.match(path, /^\.\//); assert.equal(existsSync(resolve(repo, path)), true); }
  assert.equal(codex.interface.category, 'Productivity');
});

test('declared plugin hook launches its shipped script with a real event', t => {
  const cwd = fixture(t); const hooks = read('hooks/hooks.json'); const handler = hooks.hooks.PreToolUse[0];
  assert.equal(new RegExp(handler.matcher).test('apply_patch'), true); assert.equal(new RegExp(handler.matcher).test('Bash'), true);
  const command = handler.hooks[0].command.replace('${CLAUDE_PLUGIN_ROOT}', repo);
  const match = command.match(/^node "([^"]+)"$/); assert.ok(match, 'Hook command uses a quoted script path');
  const r = invoke(match[1], [], { cwd, input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: '.geppetto/authorizations' }, cwd, hook_event_name: 'PreToolUse' }) });
  assert.equal(r.status, 0, r.stderr); assert.deepEqual(JSON.parse(r.stdout), {});
});

test('plugin UserPromptSubmit keeps message content free of injected reminders', t => {
  const cwd = fixture(t); const handler = read('hooks/hooks.json').hooks.UserPromptSubmit[0].hooks[0];
  const command = handler.command.replace('${CLAUDE_PLUGIN_ROOT}', repo);
  const match = command.match(/^node "([^"]+)"$/); assert.ok(match);
  const event = { hook_event_name: 'UserPromptSubmit', session_id: 'plugin-only', cwd, prompt: 'Revise the result using this feedback' };
  const result = invoke(match[1], [], { cwd, input: JSON.stringify(event) });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {});
  const blank = invoke(match[1], [], { cwd, input: JSON.stringify({ ...event, prompt: ' ' }) });
  assert.equal(blank.status, 0, blank.stderr); assert.deepEqual(JSON.parse(blank.stdout), {});
  const child = invoke(match[1], [], { cwd, input: JSON.stringify(event), env: { GEPPETTO_LEARNING_CHILD: '1' } });
  assert.equal(child.status, 0, child.stderr); assert.deepEqual(JSON.parse(child.stdout), {});
});

test('PR workflow reacts to body edits and runs the trusted base gate without interpolating PR prose', () => {
  const workflow = readFileSync(resolve(repo, '.github/workflows/pr-gate.yml'), 'utf8');
  assert.match(workflow, /types: \[opened, edited, synchronize, reopened\]/); assert.match(workflow, /workflow_call:/); assert.match(workflow, /ref: \$\{\{ github.event.pull_request.base.sha \}\}/); assert.match(workflow, /run: node \.\.\/geppetto\/skills\/geppetto-adopt\/scripts\/pr-event.mjs/); assert.doesNotMatch(workflow, /\$\{\{[^}]*\.body/);
});

test('package checks select both Linux versions and both Windows Node 24 shards on pull requests', () => {
  const workflow = readFileSync(resolve(repo, '.github/workflows/package-ci.yml'), 'utf8').replaceAll('\r\n', '\n');
  const events = workflow.match(/^on:\n((?: +[^\n]*\n|\n)*)/m)?.[1] ?? '';
  assert.match(events, /^  pull_request:$/m);
  const pushes = [...events.matchAll(/^  push:([^\n]*)\n((?:    [^\n]*\n|\n)*)/gm)];
  assert.deepEqual(pushes.map(([, value, filters]) => [value.trim(), filters.trim()]), [['', "branches: [main]\n    tags: ['v*']"]]);
  assert.match(events, /^  workflow_dispatch:$/m);
  assert.match(workflow, /^      fail-fast: false$/m);
  assert.match(workflow, /^        os: \[ubuntu-latest, windows-latest\]$/m);
  assert.match(workflow, /^        node: \[22, 24\]$/m);
  const prMatrix = field => {
    const expression = workflow.split('\n').find(line => line.startsWith('        ' + field + ':'));
    const match = expression?.match(/fromJSON\(github\.event_name == 'pull_request' && '([^']+)' \|\| '\[\]'\)/);
    assert.ok(match, field + ' applies to pull requests only');
    return JSON.parse(match[1]);
  };
  assert.deepEqual(prMatrix('exclude'), [{ os: 'windows-latest' }]);
  assert.deepEqual(prMatrix('include'), [
    { os: 'windows-latest', node: 24, shard: '1/2' },
    { os: 'windows-latest', node: 24, shard: '2/2' },
  ]);
  assert.match(workflow, /npm run check .*--test-shard=\{0\}.*matrix\.shard/);
});
