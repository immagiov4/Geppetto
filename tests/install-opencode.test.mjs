import { reconcileMachine } from '../skills/geppetto-adopt/scripts/machine.mjs';
import { updateNotice } from '../skills/geppetto-adopt/scripts/update-check.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, symlinkSync, unlinkSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { fixture, put, get, git, invoke, restoreEnv } from './helpers.mjs';

for (const user of [false, true]) test('OpenCode ' + (user ? 'user' : 'project') + ' owns skills and plugin, detects drift and preserves local files', async t => {
  const home = fixture(t), cwd = fixture(t), root = user ? home : cwd;
  const dir = user ? '.config/opencode' : '.opencode';
  const plugin = dir + '/plugins/geppetto.js', skill = dir + '/skills/geppetto-adopt/SKILL.md';
  const install = (...args) => invoke('install.mjs', ['--target', 'opencode', ...(user ? ['--user'] : ['--project', cwd]), ...args], { cwd, home });
  const audit = () => JSON.parse(invoke('audit.mjs', ['--project', cwd, '--json'], { cwd, home }).stdout).opencode;
  put(root, dir + '/opencode.jsonc', '// local choices');
  const preview = install('--dry-run');
  assert.equal(preview.status, 0, preview.stderr);
  assert.ok(preview.stdout.includes(plugin));
  assert.equal(existsSync(resolve(root, plugin)), false);
  const first = install();
  assert.equal(first.status, 0, first.stderr);
  assert.match(get(root, skill), /name: geppetto-adopt/);
  assert.equal(existsSync(resolve(home, '.codex/hooks.json')), false);
  assert.deepEqual(JSON.parse(get(home, '.geppetto/machine.json')).jobs, {});
  const [entry] = audit();
  assert.equal(entry.status, 'present');
  assert.equal(entry.activation, 'unverified');
  assert.equal(entry.version, JSON.parse(get(root, '.geppetto/install.json')).source.version);
  if (!user) await observeSession({ t, cwd, home, plugin, skill });
  unlinkSync(resolve(root, plugin));
  assert.deepEqual(audit()[0].drift, [plugin]);
  assert.equal(install().status, 0);
  const original = get(root, plugin);
  put(root, plugin, '// edited');
  assert.deepEqual(audit()[0].drift, [plugin]);
  assert.match(install('--uninstall').stderr, /Local edits/);
  assert.equal(get(root, plugin), '// edited');
  put(root, plugin, original);
  assert.equal(install('--uninstall').status, 0);
  for (const path of [plugin, skill]) assert.equal(existsSync(resolve(root, path)), false);
  assert.equal(get(root, dir + '/opencode.jsonc'), '// local choices');
});

for (const bare of [false, true]) test('linked checkout registration and removal, bare origin: ' + bare, async t => {
  const home = fixture(t), main = fixture(t), cwd = fixture(t);
  const owner = bare ? fixture(t) : main;
  git(main, ['init', '-q']);
  git(main, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base', '--allow-empty']);
  if (bare) assert.equal(git(main, ['clone', '--bare', '.', owner]).status, 0);
  assert.equal(git(owner, ['worktree', 'add', '--detach', cwd]).status, 0);
  const install = (...args) => invoke('install.mjs', ['--project', cwd, '--target', 'opencode', ...args], { cwd, home });
  assert.equal(install().status, 0);
  const projects = () => JSON.parse(get(home, '.geppetto/machine.json')).projects;
  assert.ok(projects()[bare ? cwd : main].opencode);
  put(home, '.geppetto/update-status.json', { epoch: 0, version: '0.0.1' });
  assert.equal(await updateNotice(cwd, { home, harness: 'opencode', now: () => 0 }), '');
  const sibling = resolve(fixture(t), process.platform === 'win32' ? 'second' : 'line\nbreak');
  assert.equal(git(owner, ['worktree', 'add', '--detach', sibling]).status, 0);
  const other = (...args) => invoke('install.mjs', ['--project', sibling, '--target', 'opencode', ...args], { cwd: sibling, home });
  assert.equal(other().status, 0);
  assert.equal(install('--uninstall').status, 0);
  assert.deepEqual(Object.keys(projects()), [bare ? sibling : main]);
  assert.equal(other('--uninstall').status, 0);
  assert.deepEqual(projects(), {});
  put(cwd, '.geppetto/install.json', { installations: { opencode: {} } });
  const result = invoke('audit.mjs', ['--project', cwd, '--json'], { cwd, home });
  assert.equal(JSON.parse(result.stdout).opencode[0].status, 'drift');
});

test('machine ownership follows the physical Git checkout through a directory link', async t => {
  const main = fixture(t), linked = fixture(t), home = fixture(t);
  git(main, ['init', '-q']);
  git(main, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base', '--allow-empty']);
  assert.equal(git(main, ['worktree', 'add', '--detach', linked]).status, 0);
  for (const root of [main, linked]) {
    const alias = resolve(fixture(t), 'project');
    symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    put(root, '.geppetto/install.json', { installations: { opencode: {} } });
    const register = uninstall => reconcileMachine(alias, 'opencode', { path: home }, { home, memoryChoice: 'none', uninstall });
    assert.deepEqual(Object.keys((await register(false)).projects), [main]);
    assert.deepEqual((await register(true)).projects, {});
    unlinkSync(resolve(root, '.geppetto/install.json'));
  }
});

test('audit flags the duplicate plugin ID when project and user both install OpenCode', t => {
  const home = fixture(t), cwd = fixture(t);
  for (const scope of [['--project', cwd], ['--user']]) {
    const result = invoke('install.mjs', ['--target', 'opencode', ...scope], { cwd, home });
    assert.equal(result.status, 0, result.stderr);
  }
  const audit = invoke('audit.mjs', ['--project', cwd, '--verify', '--json'], { cwd, home });
  const report = JSON.parse(audit.stdout);
  assert.equal(report.opencode.length, 2);
  assert.equal(report.verification.find(check => check.name === 'opencode-scope')?.pass, false);
  assert.equal(audit.status, 1);
});

test('project files only refreshes a standalone installation without touching machine state', t => {
  const home = fixture(t), cwd = fixture(t);
  const install = (...args) => invoke('install.mjs', ['--target', 'claude', '--project', cwd, ...args], { cwd, home });
  const refresh = ['--project-files-only', '--gate-sha', 'a'.repeat(40)];
  assert.match(install(...refresh).stderr, /existing standalone/);
  assert.equal(install().status, 0);
  const isolated = fixture(t);
  put(isolated, '.geppetto/learn.lock', 'active');
  assert.notEqual(install('--project-files-only').status, 0);
  assert.notEqual(install(...refresh, '--uninstall').status, 0);
  assert.notEqual(install(...refresh, '--memory', 'local').status, 0);
  const result = invoke('install.mjs', ['--target', 'claude', '--project', cwd, ...refresh], { cwd, home: isolated, env: { OPENROUTER_API_KEY: 'fixture' } });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(get(cwd, '.github/workflows/pr-gate.yml').includes('a'.repeat(40)));
  assert.equal(get(isolated, '.geppetto/learn.lock'), 'active');
  assert.equal(existsSync(resolve(isolated, '.geppetto/machine.json')), false);
});

async function observeSession({ t, cwd, home, plugin, skill }) {
  const memory = fixture(t);
  put(memory, '.git/HEAD', 'ref: refs/heads/main');
  put(memory, 'index.md', '| Bucket | Scope | Holds |\n| global | global | Synthetic preferences |');
  put(home, '.geppetto/config.json', { memory: { repo: memory, localPath: memory } });
  const hooks = {};
  const register = async (name, callback) => { hooks[name] = callback; };
  const adapter = (await import(pathToFileURL(resolve(cwd, plugin)))).default;
  const config = get(cwd, '.geppetto/config.json');
  put(cwd, '.geppetto/config.json', { ...JSON.parse(config), memory: { repo: memory, localPath: memory } });
  const previous = { ...process.env };
  try {
    process.env.HOME = process.env.USERPROFILE = home;
    await adapter.setup({ location: { directory: cwd }, session: { hook: register }, tool: { hook: register } });
    const system = [], sessionID = 'session-fixture';
    await hooks.context({ sessionID, system });
    await hooks.context({ sessionID, system });
    assert.equal(system.length, 1);
    assert.match(system[0].text, /Synthetic preferences/);
    assert.equal(get(cwd, '.geppetto/hook-events.jsonl').trim().split('\n').length, 1);
    await hooks['experimental.idle']({ sessionID });
    await hooks.context({ sessionID, system });
    assert.equal(system.length, 1);
    assert.equal(get(cwd, '.geppetto/hook-events.jsonl').trim().split('\n').length, 2);
    const read = { sessionID, tool: 'read', input: { path: skill } };
    await hooks['execute.after']({ ...read, status: 'error' });
    await hooks['execute.after']({ ...read, status: 'completed' });
    assert.equal(JSON.parse(get(cwd, '.geppetto/reads.jsonl')).path, resolve(cwd, skill));
  } finally {
    put(cwd, '.geppetto/config.json', config);
    restoreEnv(previous);
  }
}
