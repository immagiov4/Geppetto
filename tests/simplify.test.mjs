
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { existsSync, symlinkSync } from 'node:fs';
import { fixture, put, get, invoke, git, repo, restoreEnv } from './helpers.mjs';
import { executeLearning } from '../skills/geppetto-adopt/scripts/learn-runner.mjs';
import { learningFileTool } from '../skills/geppetto-adopt/scripts/learner-tools.mjs';
import { reconcileMachine } from '../skills/geppetto-adopt/scripts/machine.mjs';
import { memorySettings } from '../skills/geppetto-adopt/scripts/memory-config.mjs';

test('two repositories reuse one machine hook set, memory and maintenance jobs', async t => {
  const home = fixture(t), a = fixture(t), b = fixture(t);
  const memory = resolve(home, 'memory'); put(memory, 'index.md', '# Memory'); git(memory, ['init', '-q']);
  put(home, '.geppetto/config.json', { memory: { repo: memory, localPath: memory } });
  const source = { path: repo };
  const scheduler = async name => ({ scheduler: 'fixture', id: name, cadence: 'weekly', nextRun: '2026-11-02T09:00:00', disable: `fixture disable ${name}` });
  for (const cwd of [a, b, a]) {
    await reconcileMachine(cwd, 'codex', source, { home, scheduler });
    assert.equal(existsSync(resolve(cwd, '.codex/hooks.json')), false);
  }
  const machine = JSON.parse(get(home, '.geppetto/machine.json'));
  assert.equal(Object.keys(machine.projects).length, 2);
  assert.deepEqual(Object.keys(machine.jobs).sort(), ['curate-skills', 'maintain-memory']);
  assert.equal(machine.memory.repo, memory);
  const hooks = JSON.parse(get(home, '.codex/hooks.json')).hooks;
  for (const groups of Object.values(hooks)) {
    const commands = groups.flatMap(g => g.hooks.map(h => h.command));
    assert.equal(new Set(commands).size, commands.length);
  }
  machine.jobs['curate-skills'] = { ...machine.jobs['curate-skills'], id: 'existing-scheduler-job', status: 'scheduled' };
  put(home, '.geppetto/machine.json', machine);
  await reconcileMachine(b, 'codex', source, { home, scheduler, pluginHooks: true });
  assert.equal(JSON.parse(get(home, '.geppetto/machine.json')).jobs['curate-skills'].id, 'existing-scheduler-job');
  assert.ok(Object.values(JSON.parse(get(home, '.codex/hooks.json')).hooks).every(groups => groups.length === 0), 'plugin hooks replace the shared command copy');
  await reconcileMachine(a, 'codex', null, { home, uninstall: true });
  assert.deepEqual(Object.keys(JSON.parse(get(home, '.geppetto/machine.json')).projects), [b]);
});

test('the subscription CLI receives only file tools, with no model override or API routing', async t => {
  const cwd = fixture(t); const old = { ...process.env };
  t.after(() => restoreEnv(old));
  put(cwd, 'node_modules/@openai/codex/bin/codex.js', `const fs=require('node:fs'); let prompt=''; process.stdin.on('data',d=>prompt+=d); process.stdin.on('end',()=>{const args=process.argv.slice(2);fs.writeFileSync('native.json',JSON.stringify({args,prompt,key:process.env.OPENAI_API_KEY,child:process.env.GEPPETTO_LEARNING_CHILD}));});`);
  process.env.PATH = cwd; process.env.OPENAI_API_KEY = 'fixture-secret';
  assert.equal(await executeLearning({ cwd, prompt: 'Fixed synthetic learning prompt', host: 'codex' }), 0);
  const result = JSON.parse(get(cwd, 'native.json'));
  assert.equal(result.prompt, 'Fixed synthetic learning prompt'); assert.equal(result.key, undefined); assert.equal(result.child, '1');
  assert.ok(result.args.includes('features.shell_tool=false')); assert.ok(result.args.includes('features.multi_agent=false'));
  assert.ok(result.args.includes('read-only')); assert.ok(result.args.some(arg => arg.includes('learner-tools.mjs')));
  assert.ok(result.args.every(arg => !/--model|service_tier/.test(arg)));
});

test('learner file boundary preserves edits while excluding secret and escaped paths', async t => {
  const root = fixture(t);
  await learningFileTool(root, 'Write', { path: 'docs/lesson.md', content: 'Use the owner.' });
  await learningFileTool(root, 'Edit', { path: 'docs/lesson.md', oldText: 'owner', newText: 'existing owner' });
  assert.equal(await learningFileTool(root, 'Read', { path: 'docs/lesson.md' }), 'Use the existing owner.');
  for (const path of ['../escape', '.env', '.git/config']) await assert.rejects(learningFileTool(root, 'Write', { path, content: 'blocked' }), /scope/);
  await assert.rejects(learningFileTool(root, 'Write', { path: 'docs/lesson.md', content: 'blocked' }, true), /unavailable/);
  const messages = [{ id: 1, method: 'tools/list' }, { id: 2, method: 'tools/call', params: { name: 'Write', arguments: { path: 'docs/lesson.md', content: 'blocked' } } }];
  const result = invoke('learner-tools.mjs', [root, 'read-only', '["Read"]'], { cwd: root, input: messages.map(message => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n') + '\n' });
  assert.equal(result.status, 0, result.stderr); const replies = result.stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(replies[0].result.tools.map(tool => tool.name), ['Read']); assert.equal(replies[1].result.isError, true);
  assert.equal(get(root, 'docs/lesson.md'), 'Use the existing owner.');
});

test('learning can read bundled procedures without writing them or reading outside either scope', async t => {
  const root = fixture(t), references = fixture(t), outside = fixture(t);
  const procedure = resolve(references, 'geppetto-learn/SKILL.md');
  put(references, 'geppetto-learn/SKILL.md', 'Read the actual procedure.');
  put(outside, 'fact.md', 'Outside scope');
  assert.equal(await learningFileTool(root, 'Read', { path: procedure }, false, references), 'Read the actual procedure.');
  for (const name of ['Write', 'Edit']) await assert.rejects(learningFileTool(root, name, { path: procedure, content: 'Changed', oldText: 'Read', newText: 'Write' }, false, references), /scope/);
  await assert.rejects(learningFileTool(root, 'Read', { path: resolve(outside, 'fact.md') }, false, references), /scope/);
  symlinkSync(outside, resolve(references, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(learningFileTool(root, 'Read', { path: resolve(references, 'linked/fact.md') }, false, references), /symbolic/);
  const messages = [{ id: 1, method: 'tools/call', params: { name: 'Read', arguments: { path: procedure } } }, { id: 2, method: 'tools/call', params: { name: 'Write', arguments: { path: procedure, content: 'Forbidden' } } }];
  const r = invoke('learner-tools.mjs', [root, 'workspace-write', '["Read","Write"]', references], { cwd: root, input: messages.map(m => JSON.stringify({ jsonrpc: '2.0', ...m })).join('\n') + '\n' });
  assert.equal(r.status, 0, r.stderr); const replies = r.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(replies[0].result.content[0].text, 'Read the actual procedure.'); assert.equal(replies[1].result.isError, true);
});

test('learning resolves an explicit root alias before checking absolute paths inside it', async t => {
  const directory = fixture(t), root = fixture(t), references = fixture(t);
  const alias = resolve(directory, 'project'), packageAlias = resolve(directory, 'package'), guides = resolve(packageAlias, 'skills');
  symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  symlinkSync(references, packageAlias, process.platform === 'win32' ? 'junction' : 'dir');
  put(root, 'owner.md', 'Project owner'); put(references, 'skills/guide.md', 'Procedure');
  put(references, 'integrations/companion.md', 'Companion');
  assert.equal(await learningFileTool(alias, 'Read', { path: resolve(alias, 'owner.md') }), 'Project owner');
  assert.equal(await learningFileTool(alias, 'Read', { path: resolve(guides, 'guide.md') }, false, guides), 'Procedure');
  assert.equal(await learningFileTool(alias, 'Read', { path: resolve(packageAlias, 'integrations/companion.md') }, false, guides), 'Companion');
  await learningFileTool(alias, 'Write', { path: resolve(alias, 'owner.md'), content: 'Updated owner' });
  assert.equal(get(root, 'owner.md'), 'Updated owner');
  await assert.rejects(learningFileTool(alias, 'Write', { path: resolve(guides, 'guide.md'), content: 'Forbidden' }, false, guides), /scope/);
});

test('machine memory reuse resolves project-relative paths and keeps project bucket links local', async t => {
  const home = fixture(t), a = fixture(t), b = fixture(t);
  const checkout = resolve(a, 'memory'); put(checkout, 'index.md', '# Memory'); git(checkout, ['init', '-q']);
  put(a, '.geppetto/config.json', { memory: { repo: checkout, localPath: 'memory', buckets: ['only-a'] } });
  for (const cwd of [a, b]) {
    const result = invoke('install.mjs', ['--target', 'codex', '--project', cwd], { cwd, home });
    assert.equal(result.status, 0, result.stderr);
  }
  const memory = await memorySettings(b, home);
  assert.equal(memory.localPath, resolve(a, 'memory')); assert.deepEqual(memory.buckets, []);
  assert.equal(JSON.parse(get(b, '.geppetto/config.json')).memory, undefined);
  assert.deepEqual((await memorySettings(a, home)).buckets, ['only-a']);
});
