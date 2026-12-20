import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { cpSync, renameSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { fixture, get, git, invoke, put, repo, scripts } from './helpers.mjs';
import { reconcileMachine } from '../skills/geppetto-adopt/scripts/machine.mjs';
import { pruneNativeMemory } from '../skills/geppetto-adopt/scripts/memory-setup.mjs';
import { maintenanceLauncherText } from '../skills/geppetto-adopt/scripts/maintenance.mjs';
import { checkUpdate } from '../skills/geppetto-adopt/scripts/update-check.mjs';

const providers = '.t3/userdata/providers/antigravity';
const plugin = 'config/plugins/geppetto';
const skill = 'skills/example/SKILL.md';

test('published update check fails on stale T3 content and succeeds after repair', async t => {
  const { home, standalone, first } = profiles(t, '99.0.0');
  const { messages, run: check } = publishedCheck(t, home, standalone);
  put(first, skill, 'stale');
  assert.equal(await check(), 1);
  assert.match(messages.join('\n'), /first.*content-mismatch/);
  put(first, skill, 'current\n');
  assert.equal(await check(), 0);
});


test('verification includes registered but absent copies and ignores unrelated T3 profiles', t => {
  const { home, verify } = profiles(t);
  const missing = resolve(home, providers, 'removed', plugin);
  put(home, '.geppetto/machine.json', { projects: { [home]: { antigravity: missing } } });
  put(home, providers + '/unrelated/config/config.json', { plugins: {} });
  const result = verify();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /removed.*missing/);
  assert.doesNotMatch(result.stdout, /unrelated/);
});

test('a release directory identifies drift in the newest Claude cache and the standalone plugin', t => {
  const { home, claude, standalone } = profiles(t);
  const source = copy(fixture(t), '99.0.0');
  put(claude, skill, 'stale\n');
  put(standalone, 'hooks.json', { stale: true });
  const result = invoke('update-check.mjs', ['--verify', '--source', source], {
    home, env: { CLAUDE_CONFIG_DIR: resolve(home, '.claude') },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /claude.*content-mismatch.*SKILL\.md/);
  assert.match(result.stdout, /standalone.*content-mismatch.*hooks\.json/);
  assert.match(result.stdout, /codex.*ok/);
});

function copy(root, version, text = 'current\n') {
  put(root, 'plugin.json', { name: 'geppetto', version });
  put(root, 'hooks.json', {});
  put(root, skill, text);
  return root;
}
function profiles(t, version = '99.0.0') {
  const home = fixture(t);
  const claude = copy(resolve(home, '.claude/plugins/cache/geppetto/geppetto', version), version);
  const codex = copy(resolve(home, '.codex/plugins/cache/geppetto/geppetto', version), version);
  const standalone = copy(resolve(home, '.gemini', plugin), version);
  const first = copy(resolve(home, providers, 'first', plugin), version, 'current\r\n');
  const second = copy(resolve(home, providers, 'second', plugin), version);
  const verify = () => invoke('update-check.mjs', ['--verify'], { home, env: { CLAUDE_CONFIG_DIR: resolve(home, '.claude') } });
  return { home, claude, codex, standalone, first, second, verify };
}

test('verification names a stale T3 profile and never updates it', t => {
  const { second, verify } = profiles(t);
  copy(second, '0.38.4');
  const result = verify();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /first.*ok/);
  assert.match(result.stdout, /second.*outdated.*0\.38\.4/);
  assert.equal(JSON.parse(get(second, 'plugin.json')).version, '0.38.4');
});

test('same-version verification checks skill content, normalizes CRLF and converges after manual repair', t => {
  const { second, verify } = profiles(t);
  put(second, skill, 'stale\n');
  const result = verify();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /second.*content-mismatch.*SKILL\.md/);
  assert.match(result.stderr, /second.*content-mismatch.*SKILL\.md/);
  assert.ok(result.stderr.includes(second));
  assert.equal(get(second, skill), 'stale\n');
  put(second, skill, 'current\n');
  const aligned = verify();
  assert.equal(aligned.status, 0, aligned.stdout + aligned.stderr);
  for (const name of ['claude', 'codex', 'standalone', 'first', 'second']) assert.match(aligned.stdout, new RegExp(name + '.*ok', 'i'));
  const repeated = verify();
  assert.equal(repeated.status, 0);
  assert.equal(repeated.stdout, aligned.stdout);
});

test('explicit diagnosis reports each broken or disabled registration even before publication', async t => {
  const { home, standalone, second, verify } = profiles(t);
  put(home, providers + '/first/config/config.json', { plugins: { geppetto: { enabled: false } } });
  const disabled = verify();
  assert.match(disabled.stdout, /first.*disabled/);
  assert.equal(disabled.status, 0, disabled.stderr);

  put(second, 'plugin.json', 'invalid');
  put(home, providers + '/third/config/config.json', { plugins: { geppetto: { enabled: true } } });
  const messages = [];
  t.mock.method(console, 'log', line => messages.push(line));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ tag_name: 'v0.38.4' }));
  const status = await checkUpdate({ home, root: home, user: true, target: 'antigravity', plugin: true,
    manifest: { installations: { antigravity: { plugin: true } }, source: { path: standalone, version: '0.39.0' } } });
  assert.equal(status, 1);
  assert.match(messages.join('\n'), /first.*disabled/);
  assert.match(messages.join('\n'), /second.*inaccessible/);
  assert.match(messages.join('\n'), /third.*missing/);
});

function publishedCheck(t, home, path, check = checkUpdate) {
  const messages = [];
  t.mock.method(console, 'log', line => messages.push(line));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ tag_name: 'v99.0.0' }));
  const run = () => check({ home, root: home, user: true, target: 'antigravity', plugin: true,
    shellQuote: JSON.stringify, manifest: {
      installations: { antigravity: { plugin: true } }, source: { path, version: '99.0.0' },
    } });
  return { messages, run };
}

test('a registered standalone plugin cannot be replaced by a healthy T3 copy', async t => {
  const { home, standalone, first, verify } = profiles(t, '99.0.0');
  put(home, '.geppetto/machine.json', { projects: { app: { antigravity: standalone }, other: { antigravity: first } } });
  rmSync(standalone, { recursive: true });
  const result = verify();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /standalone.*missing/);
  assert.match(result.stdout, /first.*ok/);
  const { run, messages } = publishedCheck(t, home, standalone);
  assert.equal(await run(), 1);
  assert.match(messages.join('\n'), /Plugin \(antigravity\): missing/);
});

test('a disabled active plugin needs no repair during a published update check', async t => {
  const { home, standalone } = profiles(t, '99.0.0');
  put(home, '.gemini/config/config.json', { plugins: { geppetto: { enabled: false } } });
  const { run, messages } = publishedCheck(t, home, standalone);
  assert.equal(await run(), 0);
  assert.match(messages.join('\n'), /standalone.*disabled/);
  assert.doesNotMatch(messages.join('\n'), /Reinstall or update/);
});

test('absent plugin files are allowed only for explicitly disabled registrations', t => {
  const { home, verify } = profiles(t);
  const config = providers + '/empty/config/config.json';
  put(home, config, { plugins: { geppetto: { enabled: false } } });
  const disabled = verify();
  assert.match(disabled.stdout, /empty.*disabled/);
  assert.equal(disabled.status, 0);
  put(home, config, { plugins: { geppetto: { enabled: true } } });
  const enabled = verify();
  assert.match(enabled.stdout, /empty.*missing/);
  assert.equal(enabled.status, 1);
});

test('generated skills diagnose profiles without a bundled plugin or a cache', async t => {
  const home = fixture(t), generated = resolve(home, '.claude/skills/geppetto-adopt/scripts');
  cpSync(scripts, generated, { recursive: true });
  const { checkUpdate: generatedCheck } = await import(pathToFileURL(resolve(generated, 'update-check.mjs')));
  const source = copy(fixture(t), '99.0.0');
  const standalone = copy(resolve(home, '.gemini', plugin), '99.0.0', 'different');
  const { messages, run } = publishedCheck(t, home, source, generatedCheck);
  assert.equal(await run(), 1);
  assert.match(messages.join('\n'), /standalone.*content-mismatch/);
  rmSync(resolve(source, 'plugin.json'));
  assert.equal(await run(), 0);
  rmSync(standalone, { recursive: true });
  assert.equal(await run(), 1);
  assert.match(messages.join('\n'), /standalone.*missing/);
  const explicit = invoke('update-check.mjs', ['--verify', '--source', source], { home });
  assert.notEqual(explicit.status, 0);
  assert.match(explicit.stderr, /Invalid Geppetto reference/);
});

test('profile verification includes the distributed agents marketplace', t => {
  const { first, verify } = profiles(t);
  put(first, '.agents/plugins/marketplace.json', { stale: true });
  const result = verify();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /first.*content-mismatch.*marketplace\.json/);
});

test('a non-string version diagnoses one inaccessible profile without interrupting the rest', t => {
  const { first, verify } = profiles(t);
  put(first, 'plugin.json', { name: 'geppetto', version: ['0.39.0'] });
  const result = verify();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /first.*inaccessible/);
  assert.match(result.stdout, /second.*ok/);
});

test('a malformed unrelated T3 configuration does not create a profile', t => {
  const { home, verify } = profiles(t);
  put(home, providers + '/unrelated/config/config.json', '{');
  const result = verify();
  assert.doesNotMatch(result.stdout, /unrelated/);
  assert.equal(result.status, 0, result.stderr);
});

test('disabled registrations tolerate a broken plugin manifest', t => {
  const { home, first, verify } = profiles(t);
  put(home, providers + '/first/config/config.json', { plugins: { geppetto: { enabled: false } } });
  put(first, 'plugin.json', '{');
  const result = verify();
  assert.match(result.stdout, /first.*disabled/);
  assert.equal(result.status, 0, result.stderr);
});

test('a custom standalone registration does not require the default plugin directory', t => {
  const { home, standalone, verify } = profiles(t);
  rmSync(standalone, { recursive: true });
  const custom = copy(resolve(standalone, '../custom'), '99.0.0');
  put(home, '.geppetto/machine.json', { projects: { app: { antigravity: custom } } });
  put(home, '.gemini/config/config.json', { plugins: { geppetto: { enabled: true } } });
  const result = verify();
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /custom.*ok/);
  assert.doesNotMatch(result.stdout, /standalone/);
});

test('profile references prefer the published version and otherwise the newest valid copy', async t => {
  const { home, claude, codex, standalone, verify } = profiles(t, '99.0.0');
  copy(claude, '98.0.0');
  copy(codex, '98.0.0');
  assert.match(verify().stdout, /standalone.*ok/);
  copy(codex, '100.0.0');
  const { messages, run } = publishedCheck(t, home, standalone);
  assert.equal(await run(), 1);
  assert.match(messages.join('\n'), /Geppetto target 99\.0\.0/);
  assert.match(messages.join('\n'), /standalone.*ok/);
});

test('Claude and Codex disabled profiles are identified from their own settings', t => {
  const { home, claude, codex, verify } = profiles(t, '99.0.0');
  put(claude, skill, 'stale');
  put(codex, skill, 'stale');
  put(home, '.claude/settings.json', { enabledPlugins: { 'geppetto@geppetto': false } });
  for (const quote of ["'", '"']) {
    put(home, '.codex/config.toml', '[plugins.' + quote + 'geppetto@geppetto' + quote + '] # local\nenabled = false # off\n');
    const result = verify();
    assert.match(result.stdout, /claude.*disabled/);
    assert.match(result.stdout, /codex.*disabled/);
    assert.equal(result.status, 0, result.stderr);
  }
  put(home, '.codex/config.toml', '[plugins."geppetto@geppetto"]\n# enabled = false\n[other]\nenabled = false\n');
  put(codex, skill, 'current\n');
  assert.match(verify().stdout, /codex.*ok/);
});

test('invalid checkout settings leave the global hooks installed during uninstall', async t => {
  const home = fixture(t), root = fixture(t), source = resolve(home, '.claude/settings.json');
  put(root, '.claude/settings.local.json', '{');
  put(home, source, { hooks: { Stop: [{ hooks: [{ command: 'owned' }] }] } });
  const original = get(home, source);
  put(home, '.geppetto/machine.json', {
    projects: { [root]: { claude: repo } }, jobs: {}, hooks: { claude: { source, commands: ['owned'] } },
    nativeMemory: { [root]: { value: home } },
  });
  await assert.rejects(reconcileMachine(root, 'claude', null, { home, uninstall: true }), /JSON/);
  assert.equal(get(home, source), original);
});

test('failed job removal preserves checkout memory settings until a successful retry', async t => {
  const home = fixture(t), root = fixture(t);
  assert.equal(git(root, ['init', '-q']).status, 0);
  const settings = '.claude/settings.local.json', record = { value: home, previous: root };
  put(root, settings, { autoMemoryDirectory: home });
  put(home, '.geppetto/machine.json', {
    projects: { [root]: { claude: repo } }, hooks: {}, nativeMemory: { [root]: record },
    jobs: { 'curate-skills': { status: 'scheduled', scheduler: 'fixture' } },
  });
  const remove = success => reconcileMachine(root, 'claude', null, { home, uninstall: true, unscheduler: () => success });
  await assert.rejects(remove(false), /Disable curate-skills/);
  assert.equal(JSON.parse(get(root, settings)).autoMemoryDirectory, home);
  assert.deepEqual(JSON.parse(get(home, '.geppetto/machine.json')).nativeMemory[root], record);
  await remove(true);
  assert.equal(JSON.parse(get(root, settings)).autoMemoryDirectory, root);
});

test('default verification compares a same-version cache against the bundled package', t => {
  const home = fixture(t), version = JSON.parse(get(repo, 'plugin.json')).version;
  const cache = resolve(home, '.claude/plugins/cache/geppetto/geppetto', version);
  copy(cache, version, 'damaged');
  const result = invoke('update-check.mjs', ['--verify'], { home, env: { CLAUDE_CONFIG_DIR: resolve(home, '.claude') } });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /claude.*content-mismatch/);
});

test('native plugin state recognizes dotted and inline Codex entries and enabled registrations without caches', t => {
  const { home, claude, codex, verify } = profiles(t);
  put(codex, skill, 'stale');
  for (const setting of ['plugins."geppetto@geppetto".enabled = false', "plugins.'geppetto@geppetto' = { enabled = false }",
    '[plugins]\n"geppetto@geppetto".enabled = false # off']) {
    put(home, '.codex/config.toml', setting);
    const result = verify();
    assert.match(result.stdout, /codex.*disabled/, setting);
    assert.equal(result.status, 0, result.stderr);
  }
  for (const dir of [claude, codex]) rmSync(dir, { recursive: true });
  put(home, '.claude/settings.json', '{');
  put(home, '.codex/config.toml', '[[plugins."geppetto@geppetto"]]\n# enabled = true');
  assert.equal(verify().status, 0);
  put(home, '.claude/settings.json', { enabledPlugins: { 'geppetto@geppetto': true } });
  for (const setting of ['[plugins."geppetto@geppetto"]', 'plugins."geppetto@geppetto".enabled = true',
    "plugins.'geppetto@geppetto' = { enabled = true }"]) {
    put(home, '.codex/config.toml', setting);
    const result = verify();
    assert.match(result.stdout, /claude.*missing/);
    assert.match(result.stdout, /codex.*missing/, setting);
    assert.equal(result.status, 1);
  }
});

test('nested Antigravity installs retain distinct paths and directory-specific disablement', async t => {
  const { home, standalone, verify } = profiles(t);
  rmSync(standalone, { recursive: true });
  const one = copy(resolve(standalone, '../one/geppetto'), '99.0.0');
  const two = copy(resolve(standalone, '../two/geppetto'), '99.0.0', 'different');
  put(home, '.geppetto/machine.json', { projects: { a: { antigravity: one }, b: { antigravity: two } } });
  put(home, '.gemini/config/config.json', { plugins: { 'two/geppetto': { enabled: false } } });
  const result = verify();
  assert.match(result.stdout, /one\/geppetto.*ok/);
  assert.match(result.stdout, /two\/geppetto.*disabled/);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(await publishedCheck(t, home, one).run(), 0);
});

test('active Claude files are checked even if a newer unused cache exists', async t => {
  const home = fixture(t), version = '0.39.0', sourceDir = copy(fixture(t), version);
  const cache = resolve(home, '.claude/plugins/cache/geppetto/geppetto');
  const active = copy(resolve(cache, version), version, 'changed');
  copy(resolve(cache, '0.39.1'), '0.39.1');
  put(home, 'node_modules/@anthropic-ai/claude-code/cli.js', 'console.log(JSON.stringify([{id:"geppetto@geppetto",version:"0.39.0",enabled:true}]))');
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = home;
  const manifest = { installations: { claude: { plugin: true } }, source: { path: active, version } };
  const check = () => checkUpdate({ home, root: home, user: true, sourceDir, target: 'claude', plugin: true, manifest, shellQuote: JSON.stringify });
  const errors = t.mock.method(console, 'error', () => {});
  assert.equal(await check(), 1);
  assert.ok(errors.mock.calls.some(call => call.arguments[0].includes(active) && call.arguments[0].includes('content-mismatch')));
  put(active, skill, 'current\n');
  assert.equal(await check(), 0);
  put(active, 'plugin.json', { name: 'geppetto', version: '0.39.1' });
  assert.equal(await check(), 1);
  put(active, 'plugin.json', { name: 'geppetto', version });
  rmSync(resolve(active, skill));
  assert.equal(await check(), 1);
});

test('disabled native plugins tolerate unreadable cache directories', t => {
  const { home, verify } = profiles(t);
  for (const base of ['.claude', '.codex']) {
    const cache = resolve(home, base, 'plugins/cache/geppetto/geppetto');
    rmSync(cache, { recursive: true });
    put(home, cache, 'not a directory');
  }
  put(home, '.claude/settings.json', { enabledPlugins: { 'geppetto@geppetto': false } });
  put(home, '.codex/config.toml', 'plugins."geppetto@geppetto".enabled = false');
  const result = verify();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /claude.*disabled/);
  assert.match(result.stdout, /codex.*disabled/);
});

test('a plugin repair failure is visible on stderr even when profile files match', async t => {
  const home = fixture(t), version = '0.39.0', sourceDir = copy(fixture(t), version);
  const path = copy(resolve(home, '.gemini', plugin), version);
  for (const dir of [sourceDir, path]) rmSync(resolve(dir, 'hooks.json'));
  const manifest = { installations: { antigravity: { plugin: true } }, source: { path, version } };
  const errors = t.mock.method(console, 'error', () => {});
  assert.equal(await checkUpdate({ home, root: home, user: true, sourceDir, target: 'antigravity', plugin: true, manifest, shellQuote: JSON.stringify }), 1);
  assert.ok(errors.mock.calls.some(call => /antigravity.*repair/i.test(call.arguments[0])));
});

test('inventory failure reports the CLI error without prescribing reinstallation', async t => {
  const { home, claude } = profiles(t);
  put(home, '.geppetto/config.json', { maintenance: { enabled: false } });
  put(home, '.geppetto/bin/maintenance-launcher.mjs', maintenanceLauncherText(home, { path: claude }));
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = home;
  const { messages } = publishedCheck(t, home, claude);
  const status = await checkUpdate({ home, root: home, user: true, target: 'claude', plugin: true, shellQuote: JSON.stringify,
    manifest: { installations: { claude: { plugin: true } }, source: { path: claude, version: '99.0.0' } } });
  assert.equal(status, 1);
  assert.match(messages.join('\n'), /Plugin \(claude\): inaccessible .*claude CLI/);
  assert.doesNotMatch(messages.join('\n'), /Plugin \(claude\): missing|claude plugin install|Reconcile with/);
});

test('missing T3 repair advice targets only that profile', async t => {
  const { home, first, standalone } = profiles(t);
  rmSync(first, { recursive: true });
  const { run, messages } = publishedCheck(t, home, first);
  assert.equal(await run(), 1);
  const repair = messages.filter(line => /pull --ff-only|Reinstall or update/.test(line));
  assert.deepEqual(repair, ['Reinstall or update ' + first + ' from the published release']);
  assert.ok(!repair.join('').includes(standalone));
});

test('registered offline roots keep Claude ownership including absent linked checkouts', async t => {
  const home = fixture(t), missing = resolve(home, 'offline');
  const nativeMemory = { [missing]: { previous: 'old', value: 'active', worktrees: { [resolve(missing, 'linked')]: { value: 'active' } } } };
  put(home, '.geppetto/machine.json', { projects: { [missing]: { claude: repo } }, jobs: {}, hooks: {}, nativeMemory });
  await reconcileMachine(fixture(t), 'opencode', { path: repo }, { home, memoryChoice: 'none' });
  assert.deepEqual(JSON.parse(get(home, '.geppetto/machine.json')).nativeMemory, nativeMemory);
});

test('verification still checks cached files without Python', t => {
  const { home, codex } = profiles(t);
  put(home, '.codex/config.toml', 'plugins."geppetto@geppetto".enabled = false');
  put(codex, skill, 'stale');
  const result = invoke('update-check.mjs', ['--verify'], { home, env: { PATH: fixture(t), CLAUDE_CONFIG_DIR: resolve(home, '.claude') } });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /codex.*content-mismatch/);
});

test('invalid Codex TOML only fails verification for an expected profile', t => {
  const { home, codex, verify } = profiles(t);
  put(home, '.codex/config.toml', '[plugins."geppetto@geppetto"]\nenabled = false\nenabled = true');
  const result = verify();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /codex inaccessible.*TOML/);
  rmSync(codex, { recursive: true });
  assert.equal(verify().status, 0);
});

test('Codex ignores multiline TOML instructions and reads quoted keys in tables and inline values', t => {
  const { home, codex, verify } = profiles(t);
  put(codex, skill, 'stale');
  const section = '[plugins."geppetto@geppetto"]';
  for (const quote of ['"""', "'''"]) {
    const example = 'developer_instructions = ' + quote + '\n' + section + '\nenabled = false\n' + quote + quote[0];
    put(home, '.codex/config.toml', example + '\n' + section + '\nenabled = true');
    assert.match(verify().stdout, /codex.*content-mismatch/);
  }
  for (const entry of [section + '\n"enabled" = false', section + "\n'enabled' = false",
    'plugins."geppetto@geppetto"."enabled" = false', 'plugins."geppetto@geppetto" = { "enabled" = false }',
    'plugins = { "other" = { enabled = true }, "geppetto@geppetto" = { "enabled" = false } }',
    'plugins."geppetto\\u0040geppetto".enabled = false # effective setting',
    'plugins."geppetto\\U00000040geppetto".enabled = false']) {
    put(home, '.codex/config.toml', entry);
    const result = verify();
    assert.match(result.stdout, /codex.*disabled/, entry);
    assert.equal(result.status, 0, result.stderr);
  }
});

test('standalone verification finds native custom plugins without adopting unrelated folders', t => {
  const home = fixture(t), reference = copy(fixture(t), '0.39.0');
  const plugins = resolve(home, '.gemini/config/plugins');
  copy(resolve(plugins, 'geppetto-local'), '0.39.0', 'different');
  put(plugins, 'codex-skills/plugin.json', { name: 'codex-skills' });
  put(plugins, 'broken/plugin.json', '{');
  const result = invoke('update-check.mjs', ['--verify', '--source', reference], { home });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /geppetto-local.*content-mismatch/);
  assert.doesNotMatch(result.stdout, /codex-skills|broken|standalone/);
});

test('an active plugin newer than the target needs no downgrade or repair', async t => {
  const { home, standalone } = profiles(t);
  copy(standalone, '99.0.1');
  const { messages, run } = publishedCheck(t, home, standalone);
  assert.equal(await run(), 0);
  assert.match(messages.join('\n'), /standalone.*newer/);
  assert.doesNotMatch(messages.join('\n'), /pull --ff-only|Reinstall or update/);
});

test('pinned update checks ignore a newer online release and reject an invalid local source', async t => {
  const home = fixture(t), reference = copy(fixture(t), '0.39.0');
  const path = copy(resolve(home, '.gemini', plugin), '0.39.0');
  copy(resolve(home, providers, 'first', plugin), '0.39.1');
  const manifest = { version: 1, source: { path, version: '0.39.0' }, installations: { antigravity: { plugin: true, files: {} } } };
  put(home, '.geppetto/install.json', manifest);
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ tag_name: 'v0.39.1' }));
  const options = { home, root: home, user: true, target: 'antigravity', plugin: true, manifest, shellQuote: JSON.stringify, sourceDir: reference };
  assert.equal(await checkUpdate(options), 0);
  assert.equal(fetch.mock.callCount(), 0);
  const args = ['--target', 'antigravity', '--user', '--check-update', '--source', reference];
  const result = invoke('install.mjs', args, { home });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /standalone.*ok/);
  assert.match(result.stdout, /first.*newer/);
  put(reference, 'plugin.json', { name: 'other', version: '0.39.0' });
  await assert.rejects(checkUpdate(options), /Invalid Geppetto reference/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('uninstalled Antigravity sources no longer register missing profiles', t => {
  const { home, standalone, verify } = profiles(t);
  put(home, '.geppetto/install.json', { source: { path: resolve(standalone, '../previous') }, installations: {} });
  const result = verify();
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /previous/);
});

test('pinned checks never advise downgrading an installation ahead of the source', async t => {
  const home = fixture(t), sourceDir = copy(fixture(t), '0.39.0');
  const manifest = { source: { version: '0.39.1' }, installations: { claude: {} } };
  const log = t.mock.method(console, 'log', () => {});
  assert.equal(await checkUpdate({ home, root: home, user: true, sourceDir, target: 'claude', manifest, shellQuote: JSON.stringify }), 0);
  assert.doesNotMatch(log.mock.calls.map(call => call.arguments[0]).join('\n'), /Reconcile with/);
});

test('scripts alone cannot stand in for an installed skill', t => {
  const { claude, verify } = profiles(t);
  rmSync(resolve(claude, skill));
  put(claude, 'skills/example/scripts/tool.mjs', 'export {}');
  const result = verify();
  assert.match(result.stdout, /claude.*inaccessible.*incomplete package/);
  assert.match(result.stdout, /codex.*ok/);
  assert.equal(result.status, 1);
});

test('incomplete packages cannot serve as healthy profiles or verification references', t => {
  const { claude, codex, home, verify } = profiles(t);
  rmSync(resolve(claude, 'skills'), { recursive: true });
  rmSync(resolve(codex, skill));
  const result = verify();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /claude.*inaccessible.*incomplete package/);
  assert.match(result.stdout, /codex.*inaccessible.*incomplete package/);
  assert.match(result.stdout, /standalone.*ok/);
  assert.match(result.stderr, /incomplete package/);
  const invalid = invoke('update-check.mjs', ['--verify', '--source', claude], { home });
  assert.match(invalid.stderr, /Invalid Geppetto reference/);
});

test('disabled native profiles without a cache remain visible', t => {
  const { home, claude, codex, verify } = profiles(t);
  for (const dir of [claude, codex]) rmSync(dir, { recursive: true });
  put(home, '.claude/settings.json', { enabledPlugins: { 'geppetto@geppetto': false } });
  put(home, '.codex/config.toml', 'plugins."geppetto@geppetto".enabled = false');
  const result = verify();
  assert.match(result.stdout, /claude.*disabled/);
  assert.match(result.stdout, /codex.*disabled/);
  assert.equal(result.status, 0, result.stderr);
});

test('a disabled standalone plugin does not override explicitly enabled custom copies', t => {
  const { home, standalone, verify } = profiles(t);
  put(standalone, skill, 'stale');
  copy(resolve(standalone, '../custom'), '99.0.0');
  const nested = copy(resolve(standalone, '../team/geppetto'), '99.0.0');
  put(home, '.geppetto/machine.json', { projects: { a: { antigravity: nested } } });
  put(home, '.gemini/config/config.json', { plugins: { geppetto: { enabled: false }, custom: { enabled: true }, 'team/geppetto': { enabled: true } } });
  const result = verify();
  assert.match(result.stdout, /standalone.*disabled/);
  assert.match(result.stdout, /custom.*ok/);
  assert.match(result.stdout, /team\/geppetto.*ok/);
  assert.equal(result.status, 0, result.stderr);
});

test('pinned project checks resolve CI pins from the archive, checkout or release tag', async t => {
  const root = fixture(t), home = fixture(t), sourceDir = copy(fixture(t), '0.39.0');
  const commit = 'a'.repeat(40), remote = 'b'.repeat(40);
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    assert.match(url, /\/commits\/v0\.39\.0$/);
    return Response.json({ sha: remote });
  });
  const log = t.mock.method(console, 'log', () => {});
  const check = async (sha, status) => {
    log.mock.resetCalls();
    await checkUpdate({ home, root, sourceDir, user: false, target: 'claude', manifest: { installations: {} }, shellQuote: JSON.stringify });
    const lines = log.mock.calls.map(call => call.arguments[0]);
    assert.ok(lines.includes('Project CI pin: ' + status));
    assert.ok(lines.some(line => line.endsWith('--gate-sha ' + sha)));
  };
  put(sourceDir, 'release-source.json', { commit });
  put(root, '.github/workflows/pr-gate.yml', 'repository: immagiov4/Geppetto\nref: ' + commit);
  await check(commit, 'current');
  put(sourceDir, 'release-source.json', { commit: 'invalid' });
  await check(remote, 'missing or outdated');
  for (const args of [['init', '-q'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'base']])
    assert.equal(git(sourceDir, args).status, 0);
  await check(git(sourceDir, ['rev-parse', 'HEAD']).stdout.trim(), 'missing or outdated');
  assert.equal(fetch.mock.callCount(), 1);
});

test('an offline linked checkout retains ownership until Git removes the registration', async t => {
  const main = fixture(t), parent = fixture(t), linked = resolve(parent, 'linked');
  for (const args of [['init', '-q'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'base'],
    ['worktree', 'add', '--detach', linked]]) assert.equal(git(main, args).status, 0);
  const machine = { projects: { [main]: { claude: repo } }, nativeMemory: { [main]: { worktrees: { [linked]: { previous: 'old', value: 'active' } } } } };
  renameSync(linked, resolve(parent, 'offline'));
  machine.nativeMemory[linked] = { previous: 'legacy', value: 'active' };
  assert.equal(await pruneNativeMemory(machine), false);
  assert.equal(machine.nativeMemory[linked].previous, 'legacy');
  assert.equal(machine.nativeMemory[main].worktrees[linked].previous, 'old');
  assert.equal(git(main, ['worktree', 'prune', '--expire', 'now']).status, 0);
  assert.equal(await pruneNativeMemory(machine), true);
  assert.equal(machine.nativeMemory[main].worktrees, undefined);
  assert.equal(machine.nativeMemory[linked], undefined);
});

test('incomplete worktree discovery protects missing legacy ownership records', async t => {
  const main = fixture(t), linked = resolve(main, 'offline');
  put(main, '.git', 'gitdir: unavailable');
  for (const project of [main, resolve(main, 'invalid\0entry'), resolve(main, 'disconnected')]) {
    const machine = { projects: { [project]: {} }, nativeMemory: { [linked]: { previous: 'old', value: 'active' } } };
    assert.equal(await pruneNativeMemory(machine), false);
    assert.equal(machine.nativeMemory[linked].previous, 'old');
  }
});

test('unknown paths and failed Git discovery preserve native memory ownership', async t => {
  const main = fixture(t), invalid = resolve(main, 'invalid\0entry');
  put(main, '.git', 'gitdir: unavailable');
  const entry = { previous: 'old', value: 'active', worktrees: { [resolve(main, 'offline')]: { value: 'linked' } } };
  const machine = { nativeMemory: { [invalid]: structuredClone(entry), [main]: structuredClone(entry) } };
  assert.equal(await pruneNativeMemory(machine), false);
  assert.deepEqual(machine.nativeMemory, { [invalid]: entry, [main]: entry });
});

test('machine reconciliation prunes vanished roots and keeps live ownership and shared memory intact', async t => {
  const home = fixture(t), active = fixture(t), dead = resolve(home, '.t3/worktrees/app/t3-gone');
  const value = fixture(t);
  put(value, 'index.md', 'shared');
  const record = { previous: '/before', value };
  put(home, '.geppetto/machine.json', { projects: {}, jobs: {}, hooks: {}, nativeMemory: { [active]: record, [dead]: record } });
  await reconcileMachine(fixture(t), 'opencode', { path: repo }, { home, memoryChoice: 'none' });
  assert.deepEqual(JSON.parse(get(home, '.geppetto/machine.json')).nativeMemory, { [active]: record });
  assert.equal(get(value, 'index.md'), 'shared');
});

test('linked checkouts share a machine key and restore their own Claude settings', async t => {
  const home = fixture(t), main = fixture(t), linked = resolve(home, '.t3/worktrees/app/t3-linked');
  assert.equal(git(main, ['init', '-q']).status, 0);
  assert.equal(git(main, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'base']).status, 0);
  assert.equal(git(main, ['worktree', 'add', '--detach', linked]).status, 0);
  const settings = '.claude/settings.local.json';
  for (const root of [main, linked]) {
    put(root, '.geppetto/config.json', { memory: { buckets: ['app'] } });
    put(root, settings, { autoMemoryDirectory: root });
    await reconcileMachine(root, 'opencode', { path: repo }, { home, memoryChoice: 'local' });
  }
  const memory = JSON.parse(get(home, '.geppetto/machine.json')).nativeMemory;
  assert.deepEqual(Object.keys(memory), [main]);
  assert.equal(memory[main].previous, main);
  assert.equal(JSON.parse(get(linked, settings)).autoMemoryDirectory, resolve(home, 'geppetto-memory/buckets/app/claude') + '/');
  const before = get(home, '.geppetto/machine.json'), linkedSettings = get(linked, settings);
  put(main, '.geppetto/install.json', 'invalid');
  await assert.rejects(reconcileMachine(linked, 'opencode', null, { home, uninstall: true }), /Invalid JSON/);
  assert.equal(get(linked, settings), linkedSettings);
  assert.equal(get(home, '.geppetto/machine.json'), before);
  put(main, '.geppetto/install.json', { installations: { opencode: {} } });
  await reconcileMachine(linked, 'opencode', null, { home, uninstall: true });
  assert.equal(JSON.parse(get(linked, settings)).autoMemoryDirectory, linked);
  assert.equal(JSON.parse(get(main, settings)).autoMemoryDirectory, memory[main].value);
  await reconcileMachine(main, 'opencode', null, { home, uninstall: true });
  assert.equal(JSON.parse(get(main, settings)).autoMemoryDirectory, main);
});
