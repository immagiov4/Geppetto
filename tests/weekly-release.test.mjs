import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fixture, get, invoke, put, restoreEnv, scripts } from './helpers.mjs';
import { finishInstallation } from '../skills/geppetto-adopt/scripts/weekly-publish.mjs';
import { installWeeklyRelease } from '../skills/geppetto-adopt/scripts/weekly-release.mjs';

const version = '2.0.0', merged = 'a'.repeat(40);
const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true, stdio: 'pipe', encoding: 'utf8' }).trim();

test('weekly delivery skips standalone projects without explicit permission before resolving their remote', async t => {
  const home = fixture(t), project = fixture(t);
  put(home, '.geppetto/machine.json', { projects: { [project]: { claude: true } } });
  put(project, '.geppetto/install.json', { installations: { claude: {} } });
  put(project, '.geppetto/config.json', { weekly: { upgradePullRequest: 'true' } });
  await installWeeklyRelease({ home, version, merged, execute: assert.fail, resolveRemote: assert.fail });
});

test('one isolated upgrade PR survives retries and stays pending after merge until the local installation catches up', async t => {
  const home = fixture(t), project = fixture(t), url = fixture(t);
  const source = resolve(home, '.geppetto/releases', version);
  cpSync(scripts, resolve(source, 'skills/geppetto-adopt/scripts'), { recursive: true });
  cpSync(resolve(scripts, '../../../hooks'), resolve(source, 'hooks'), { recursive: true });
  cpSync(resolve(scripts, '../../../integrations'), resolve(source, 'integrations'), { recursive: true });
  put(source, 'plugin.json', { version });
  put(source, 'release-source.json', { commit: merged });
  put(source, 'package.json', { name: 'geppetto', version });
  put(source, 'skills/sample/SKILL.md', 'new');
  const file = '.claude/skills/sample/SKILL.md';
  const manifest = { version: 1, source: { version: '1.0.0' }, installations: { claude: { files: { [file]: createHash('sha256').update('old').digest('hex') } } } };
  put(home, '.geppetto/machine.json', { projects: { [project]: { claude: true } }, jobs: {}, hooks: {} });
  git(url, 'init', '--bare', '-b', 'main');
  git(project, 'init', '-b', 'main');
  git(project, 'config', 'user.name', 'Fixture');
  git(project, 'config', 'user.email', 'fixture@example.invalid');
  put(project, file, 'old');
  put(project, '.gitignore', '.claude/skills/sample/extra.mjs\n');
  put(source, 'skills/sample/extra.mjs', 'new module');
  put(project, '.geppetto/config.json', { ci: { enabled: false }, weekly: { upgradePullRequest: true } });
  git(project, 'add', '.');
  git(project, 'commit', '-m', 'base');
  let base = git(project, 'rev-parse', 'HEAD');
  git(project, 'push', url, 'main');
  put(project, file, 'dirty');
  put(project, '.geppetto/install.json', manifest);
  const pr = 'https://github.com/fixture/project/pull/42';
  git(project, 'config', '--unset', 'user.email');
  put(home, 'no-global', '[core]\n\tautocrlf = input\n');
  let creates = 0, state = 'OPEN', branch, foreign = false;
  const execute = (program, args, cwd) => {
    if (program === 'gh') {
      if (args[1] === 'list') return JSON.stringify(creates ? [{
        url: pr, state, headRefOid: foreign || git(url, 'rev-parse', branch), isCrossRepository: false, baseRefName: 'main',
      }] : []);
      assert.equal(args[1], 'create');
      branch = args[args.indexOf('--head') + 1];
      creates++;
      return pr;
    }
    return execFileSync(program, args, { cwd, windowsHide: true, stdio: 'pipe', encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: resolve(home, 'no-global'), GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  };
  const pending = resolve(home, 'pending-delivery.json');
  const run = async () => {
    const checkpoint = existsSync(pending) ? JSON.parse(get(home, 'pending-delivery.json')) : { version };
    const delivery = finishInstallation(pending, checkpoint, { home, version, merged, execute, resolveRemote: () => ({ url, base, defaultBranch: 'main', repository: 'fixture/project' }) });
    await assert.rejects(delivery, /upgrades pending/);
    return JSON.parse(get(home, 'pending-delivery.json')).upgrades;
  };
  const expected = { project, target: 'claude', installed: '1.0.0', proposed: version, pr, acceptance: 'open' };
  assert.deepEqual(await run(), [expected]);
  assert.equal(git(url, 'show', branch + ':' + file), 'new');
  assert.equal(git(url, 'show', branch + ':.claude/skills/sample/extra.mjs'), 'new module');
  assert.equal(git(url, 'show', '-s', '--format=%ae', branch), 'weekly@geppetto.invalid');
  git(project, 'config', 'user.email', 'fixture@example.invalid');
  const unrelated = git(url, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit-tree', base + '^{tree}', '-m', 'unrelated root');
  foreign = git(url, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit-tree', branch + '^{tree}', '-p', unrelated, '-m', 'same upgrade on another history');
  git(url, 'update-ref', 'refs/heads/foreign', foreign);
  const [failed] = await run();
  assert.equal(failed.acceptance, 'failed');
  assert.equal(failed.pr, pr);
  foreign = false;
  put(project, '.geppetto/install.json', {});
  assert.deepEqual(await run(), [{ ...expected, acceptance: 'missing-installation' }]);
  put(project, '.geppetto/install.json', manifest);
  assert.equal(git(url, 'ls-tree', branch, '--', '.geppetto/install.json'), '');
  assert.equal(git(url, 'rev-parse', 'main'), base);
  assert.equal(get(project, file), 'dirty');
  put(project, 'README.md', 'unrelated');
  git(project, 'add', 'README.md');
  git(project, 'commit', '-m', 'unrelated');
  git(project, 'push', url, 'main');
  base = git(project, 'rev-parse', 'HEAD');
  assert.deepEqual(await run(), [expected]);
  state = 'CLOSED';
  assert.deepEqual(await run(), [{ ...expected, acceptance: 'closed' }]);
  put(project, '.geppetto/install.json', { installations: { claude: { plugin: true } } });
  put(home, '.geppetto/machine.json', { projects: {}, jobs: {}, hooks: {} });
  await finishInstallation(pending, JSON.parse(get(home, 'pending-delivery.json')), { home, version, merged, execute: assert.fail });
  assert.equal(existsSync(pending), false);
  put(home, '.geppetto/machine.json', { projects: { [project]: { claude: true } }, jobs: {}, hooks: {} });
  put(project, '.geppetto/install.json', manifest);
  assert.deepEqual(await run(), [{ ...expected, acceptance: 'closed' }]);
  put(project, '.geppetto/config.json', {});
  await finishInstallation(pending, JSON.parse(get(home, 'pending-delivery.json')), { home, version, merged, execute, resolveRemote: assert.fail });
  assert.equal(existsSync(pending), false);
  put(project, '.geppetto/config.json', { ci: { enabled: false }, weekly: { upgradePullRequest: true } });
  state = 'MERGED';
  assert.deepEqual(await run(), [{ ...expected, acceptance: 'merged' }]);
  assert.equal(creates, 1);
  // Simulate checking out the merged PR while keeping the old local ownership manifest.
  git(project, 'fetch', url, branch);
  git(project, 'restore', '--source=FETCH_HEAD', '--', '.claude/skills');
  const local = invoke(resolve(source, 'skills/geppetto-adopt/scripts/install.mjs'),
    ['--project', project, '--target', 'claude', '--gate-sha', merged], { cwd: project, home });
  assert.equal(local.status, 0, local.stderr);
  assert.equal(JSON.parse(get(project, '.geppetto/install.json')).source.version, version);
  put(project, file, 'dirty');
  assert.equal((await run())[0].acceptance, 'local-changes');
  put(project, file, 'new');
  await finishInstallation(pending, { version }, { home, version, merged, execute, resolveRemote: assert.fail });
  assert.equal(existsSync(pending), false);
});

test('agents plugin updates use the Codex CLI and cache but keep the installer target', async t => {
  const home = fixture(t), env = { ...process.env };
  t.after(() => restoreEnv(env));
  process.env.PATH = home;
  process.env.CODEX_HOME = resolve(home, 'codex-home');
  const cli = process.platform === 'win32' ? 'codex.exe' : 'codex';
  put(home, cli, '');
  put(home, '.geppetto/install.json', { installations: { agents: { plugin: true } } });
  const cache = resolve(process.env.CODEX_HOME, 'plugins/cache/geppetto/geppetto', version);
  put(cache, 'plugin.json', { version });
  const commands = [];
  await installWeeklyRelease({ home, version, merged, execute: (program, args) => commands.push([program, ...args]) });
  assert.deepEqual(commands.slice(0, 2), [
    [resolve(home, cli), 'plugin', 'marketplace', 'upgrade', 'geppetto'],
    [resolve(home, cli), 'plugin', 'add', 'geppetto@geppetto'],
  ]);
  assert.deepEqual(commands.at(-1), [process.execPath, resolve(cache, 'skills/geppetto-adopt/scripts/install.mjs'), '--target', 'agents', '--user', '--plugin-hooks']);
});

test('registered OpenCode copies at or above the release stay local, including user installs', async t => {
  const home = fixture(t), project = fixture(t);
  const file = '.opencode/skills/geppetto-adopt/SKILL.md', plugin = '.opencode/plugins/geppetto.js';
  put(home, '.geppetto/machine.json', { projects: { [project]: { opencode: true } } });
  put(home, '.geppetto/install.json', { installations: { agents: { plugin: false }, opencode: { plugin: false } } });
  put(home, '.geppetto/releases/' + version + '/plugin.json', { version });
  put(home, '.geppetto/releases/' + version + '/release-source.json', { commit: merged });
  put(project, '.geppetto/config.json', { weekly: { upgradePullRequest: true } });
  put(project, file, 'later');
  put(project, plugin, 'later');
  put(project, '.geppetto/install.json', {
    source: { version: '2.10.0' },
    installations: { opencode: { files: Object.fromEntries([file, plugin].map(path => [path, createHash('sha256').update('later').digest('hex')])) } },
  });
  const commands = [];
  const upgrades = await installWeeklyRelease({ home, version, merged, resolveRemote: assert.fail, execute: (program, args) => commands.push(args.slice(1)) });
  assert.deepEqual(commands, ['agents', 'opencode'].flatMap(target => [
    ['--target', target, '--user', '--check-update'], ['--target', target, '--user'],
  ]));
  put(home, '.geppetto/install.json', { source: { version: '2.10.0' }, installations: { opencode: { plugin: false } } });
  put(project, plugin, 'locally modified');
  const [changed] = await installWeeklyRelease({ home, version, merged, resolveRemote: assert.fail, execute: assert.fail });
  assert.equal(changed.acceptance, 'local-changes');
  assert.deepEqual(upgrades, [{ project, target: 'opencode', installed: '2.10.0', proposed: version, acceptance: 'installed' }]);
});
