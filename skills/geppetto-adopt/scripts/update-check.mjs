import { machineProject } from './project-records.mjs';
import { openCodeStatus } from './opencode.mjs';
import { readdirSync } from 'node:fs';
import { mkdir, readFile, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { basename, dirname, relative, resolve } from 'node:path';
import { isUtf8 } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import { atomicJson, claimFile, cli, contained, exists, filesUnder, isMain, jsonFile, parseArgs, run, UsageError, userHome } from './common.mjs';
import { connectCodex, hookTrust, samePath } from './codex-hook-trust.mjs';
import { maintenanceJobs, maintenanceLauncherText, maintenanceRegistrationStatus } from './maintenance.mjs';
import { memoryConfiguration } from './memory-config.mjs';
import { parseJobRegistry } from './memory-jobs.mjs';
import { learningCommand } from './learn-runner.mjs';
import { logHookEvent } from './hook-events.mjs';

const upstream = 'https://api.github.com/repos/immagiov4/Geppetto';
const pluginId = 'geppetto@geppetto';
const pluginRepair = {
  claude: ['claude plugin marketplace update geppetto', 'claude plugin update geppetto@geppetto'],
  codex: ['codex plugin marketplace upgrade geppetto', 'codex plugin add geppetto@geppetto'],
  antigravity: ['git -C ~/.gemini/config/plugins/geppetto pull --ff-only', 'Reinstall or update ~/.gemini/config/plugins/geppetto from the published release'],
};
const installer = fileURLToPath(new URL('./install.mjs', import.meta.url));

// Git checkouts can differ in text line endings while containing the same package.
export const payloadHash = bytes => createHash('sha256').update(
  isUtf8(bytes) && !bytes.includes(0) ? bytes.toString('utf8').replaceAll('\r\n', '\n') : bytes
).digest('hex');

const distributed = ['skills', 'scripts', 'hooks', 'integrations', '.claude-plugin', '.codex-plugin', '.agents/plugins', 'plugin.json', 'hooks.json', 'package.json'];

export async function payloadDifference(source, copy, required) {
  const inventory = async root => {
    const paths = [];
    for (const name of required ?? distributed) {
      const absolute = resolve(root, name);
      if (!required && !await exists(absolute)) continue;
      if (name.endsWith('.json')) paths.push(name);
      else for (const file of filesUnder(absolute)) paths.push(relative(root, file));
    }
    return paths;
  };
  const expected = await inventory(source), actual = new Set(await inventory(copy));
  for (const path of expected) {
    if (!actual.delete(path)) return path;
    if (payloadHash(await readFile(resolve(source, path))) !== payloadHash(await readFile(resolve(copy, path)))) return path;
  }
  return actual.values().next().value;
}

function directories(root) {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() || entry.isSymbolicLink()).map(entry => entry.name).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

const isNumericVersion = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value);

async function hasSkills(dir) {
  const skills = resolve(dir, 'skills');
  return await exists(skills) && filesUnder(skills).some(file => basename(file) === 'SKILL.md');
}

async function nativePluginState(name, base) {
  if (name === 'claude') {
    const enabled = (await jsonFile(resolve(base, 'settings.json'), {}))?.enabledPlugins?.[pluginId];
    return enabled === true ? 'enabled' : enabled === false ? 'disabled' : undefined;
  }
  const file = resolve(base, 'config.toml');
  if (!await exists(file)) return;
  const script = `import json, sys, tomllib
with open(sys.argv[1], "rb") as file:
    entry = tomllib.load(file).get("plugins", {}).get(sys.argv[2])
print(json.dumps(None if not isinstance(entry, dict) else "disabled" if entry.get("enabled") is False else "enabled"))`;
  const interpreters = process.platform === 'win32' ? [['python'], ['py', '-3'], ['python3']] : [['python3'], ['python'], ['py', '-3']];
  for (const [exe, ...args] of interpreters) {
    const result = run(exe, [...args, '-I', '-c', script, file, pluginId], { timeout: 3000 });
    if (result.error?.code === 'ENOENT' || result.status === 9009 || result.stderr?.includes("No module named 'tomllib'")) continue;
    if (result.status !== 0) throw new Error(result.stderr?.includes('TOMLDecodeError') ? 'Invalid Codex TOML' : 'Cannot read Codex configuration');
    return JSON.parse(result.stdout) ?? undefined;
  }
}

async function discoverProfiles(home, expected, sourcePath) {
  const profiles = [];
  const machine = await jsonFile(resolve(home, '.geppetto/machine.json'), {});
  const adopted = await jsonFile(resolve(home, '.geppetto/install.json'), {});
  const registered = name => expected === name || machine.hooks?.[name]?.source === 'plugin'
    || adopted.installations?.[name]?.plugin || (name === 'codex' && adopted.installations?.agents?.plugin);
  const standalone = resolve(home, '.gemini/config');
  const pluginsRoot = resolve(standalone, 'plugins');
  const standard = resolve(pluginsRoot, 'geppetto');
  const custom = new Set();
  async function inspect(name, dir, configDir, required = false, disabled = false) {
    const profile = { name, dir };
    try {
      const dirExists = await exists(dir);
      // An absent, unregistered default path must not inherit a custom install's settings.
      if (dir === standard && !dirExists && !required && custom.size) return;
      let config;
      try { if (configDir) config = await jsonFile(resolve(configDir, 'config.json'), {}); }
      catch (error) {
        if (!required && !dirExists) return;
        throw error;
      }
      const plugins = config?.plugins;
      const registration = configDir === standalone && dir !== standard
        ? plugins?.[relative(pluginsRoot, dir).replaceAll('\\', '/')] ?? plugins?.[basename(dir)] ?? plugins?.geppetto
        : plugins?.geppetto;
      if (!required && !registration && !dirExists) return;
      if (disabled || registration?.enabled === false) {
        profile.status = 'disabled';
        const manifest = await jsonFile(resolve(dir, 'plugin.json'), null).catch(() => null);
        if (isNumericVersion(manifest?.version)) profile.version = manifest.version;
        profiles.push(profile);
        return;
      }
      const manifest = await jsonFile(resolve(dir, 'plugin.json'), null);
      if (!manifest) profile.status = 'missing';
      else if (manifest.name !== 'geppetto' || !isNumericVersion(manifest.version)) profile.status = 'inaccessible';
      else {
        profile.version = manifest.version;
        if (manifest.disabled === true) profile.status = 'disabled';
        else if (!await hasSkills(dir)) {
          profile.status = 'inaccessible';
          profile.detail = 'incomplete package';
        }
      }
    } catch (error) {
      profile.status = 'inaccessible';
      profile.detail = error.cause?.code ?? error.code ?? 'invalid configuration';
    }
    profiles.push(profile);
  }
  for (const [name, override] of [['claude', process.env.CLAUDE_CONFIG_DIR], ['codex', process.env.CODEX_HOME]]) {
    const base = home === userHome() && override || resolve(home, '.' + name);
    const cache = resolve(base, 'plugins/cache/geppetto/geppetto');
    try {
      let state;
      try { state = await nativePluginState(name, base); }
      catch (error) {
        if (!registered(name) && !directories(cache).some(isNumericVersion)) continue;
        throw error;
      }
      const latest = state !== 'disabled' && directories(cache).filter(isNumericVersion).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
      const expectedCopy = latest || registered(name);
      if (!expectedCopy && !state) continue;
      const disabled = state === 'disabled';
      if (latest) await inspect(name, resolve(cache, latest), null, true, disabled);
      else profiles.push({ name, dir: cache, status: disabled ? 'disabled' : 'missing' });
    } catch (error) {
      profiles.push({ name, dir: cache, status: 'inaccessible', detail: error.code ?? error.message });
    }
  }
  const providers = resolve(home, '.t3/userdata/providers/antigravity');
  const registeredIds = new Set();
  let standardRegistered = false;
  const activeSource = Object.keys(adopted.installations ?? {}).length ? adopted.source?.path : undefined;
  for (const path of [sourcePath, activeSource, ...Object.values(machine.projects ?? {}).map(targets => targets.antigravity)]) {
    if (typeof path !== 'string') continue;
    if (samePath(path, standard)) standardRegistered = true;
    else if (contained(pluginsRoot, path) && !samePath(path, pluginsRoot)) custom.add(resolve(path));
    if (!contained(providers, path)) continue;
    const id = relative(providers, path).split(/[/\\]/)[0];
    if (id && samePath(resolve(providers, id, 'config/plugins/geppetto'), path)) registeredIds.add(id);
  }
  try {
    for (const name of directories(pluginsRoot)) {
      const dir = resolve(pluginsRoot, name);
      if (samePath(dir, standard) || custom.has(dir)) continue;
      // Only a valid manifest identifies an otherwise unregistered plugin.
      const manifest = await jsonFile(resolve(dir, 'plugin.json'), null).catch(() => null);
      if (manifest?.name === 'geppetto') custom.add(dir);
    }
  } catch (error) {
    profiles.push({ name: 'antigravity plugins', dir: pluginsRoot, status: 'inaccessible', detail: error.code ?? error.message });
  }
  await inspect('antigravity standalone', standard, standalone,
    standardRegistered || (registered('antigravity') && !custom.size && !registeredIds.size));
  for (const dir of custom) await inspect('antigravity ' + relative(pluginsRoot, dir).replaceAll('\\', '/'), dir, standalone, true);
  try {
    for (const id of new Set([...registeredIds, ...directories(providers)])) {
      const config = resolve(providers, id, 'config');
      await inspect('antigravity T3 ' + id, resolve(config, 'plugins/geppetto'), config, registeredIds.has(id));
    }
  } catch (error) {
    profiles.push({ name: 'antigravity T3', dir: providers, status: 'inaccessible', detail: error.code });
  }
  return profiles;
}

async function profileReference(profiles, source, fallbackSource, release) {
  const available = profiles.filter(profile => !profile.status)
    .sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }));
  const cached = available.find(profile => ['claude', 'codex'].includes(profile.name));
  const bundled = resolve(dirname(installer), '../../..');
  const candidates = source ? [source] : [bundled, cached?.dir, fallbackSource, ...available.map(profile => profile.dir)];
  let newest;
  for (const dir of new Set(candidates.filter(Boolean))) {
    let manifest;
    try {
      manifest = await jsonFile(resolve(dir, 'plugin.json'), {});
      if (manifest?.name !== 'geppetto' || !isNumericVersion(manifest.version) || !await hasSkills(dir)) continue;
    } catch (error) { if (source) throw error; continue; }
    const candidate = { dir, version: manifest.version };
    if (source || candidate.version === release) return candidate;
    if (!newest || olderVersion(newest.version, candidate.version)) newest = candidate;
  }
  if (source) throw new Error('Invalid Geppetto reference: ' + source);
  return newest;
}

async function verifyProfiles(profiles, { release, source, fallbackSource } = {}) {
  const reference = await profileReference(profiles, source, fallbackSource, release);
  if (!profiles.length) {
    if (!release) console.log('Geppetto profiles: missing');
    return release ? 0 : 1;
  }
  const version = !reference || olderVersion(reference.version, release) ? release : reference.version;
  console.log('Geppetto target ' + (version ?? 'unknown') + (reference ? ' (local reference ' + reference.dir + ')' : ' (no local reference)'));
  const failures = [];
  for (const profile of profiles) {
    const { name, dir } = profile;
    let { status, detail } = profile;
    if (!status && olderVersion(profile.version, version)) status = 'outdated';
    if (!status && olderVersion(version, profile.version)) status = 'newer';
    if (!status && (!reference || profile.version !== reference.version)) {
      status = 'inaccessible';
      detail = 'no matching reference';
    }
    if (!status) {
      try {
        if (dir !== reference.dir) detail = await payloadDifference(reference.dir, dir);
        status = detail ? 'content-mismatch' : 'ok';
      } catch (error) {
        status = 'inaccessible';
        detail = error.code ?? error.message;
      }
    }
    console.log([name, status, profile.version, detail, dir].filter(Boolean).join(' | '));
    if (!['ok', 'disabled', 'newer'].includes(status)) failures.push([name, status, detail, dir].filter(Boolean).join(' '));
  }
  if (failures.length) console.error('Geppetto profile verification failed: ' + failures.join(', ') + '. Update the listed copies explicitly and verify again.');
  return failures.length ? 1 : 0;
}

if (isMain(import.meta.url)) await cli(async args => {
  const opts = parseArgs(args, { flags: ['--verify'], values: ['--source'] });
  if (!opts['--verify'] || opts._.length) throw new UsageError('Usage: update-check.mjs --verify [--source <release directory>]');
  return verifyProfiles(await discoverProfiles(userHome()), { source: opts['--source'] && resolve(opts['--source']) });
});

async function antigravityStandaloneHooksHealthy(home, machine) {
  const registration = machine?.hooks?.antigravity;
  if (!registration || registration.source === 'plugin' || !Array.isArray(registration.commands) || !registration.commands.length) return false;
  const settings = await jsonFile(registration.source, null);
  const spec = settings?.geppetto;
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return false;
  const present = new Set();
  for (const event of ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']) {
    for (const hook of Array.isArray(spec[event]) ? spec[event] : []) if (typeof hook?.command === 'string') present.add(hook.command);
  }
  for (const event of ['PreToolUse', 'PostToolUse']) {
    for (const group of Array.isArray(spec[event]) ? spec[event] : []) {
      for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) if (typeof hook?.command === 'string') present.add(hook.command);
    }
  }
  return registration.commands.every(cmd => present.has(cmd));
}

function activeProfile(profiles, target, sourcePath, home) {
  if (target !== 'antigravity') return profiles.find(profile => profile.name === target);
  const candidates = profiles.filter(profile => profile.name.startsWith('antigravity '));
  if (sourcePath) {
    const match = candidates.find(profile => samePath(profile.dir, sourcePath));
    if (match || contained(resolve(home, '.gemini/config/plugins'), sourcePath) ||
        contained(resolve(home, '.t3/userdata/providers/antigravity'), sourcePath)) return match;
  }
  return candidates[0];
}

async function installedPlugin(target, root, active) {
  if (target === 'antigravity') {
    if (!active || active.status) return undefined;
    return { version: active.version, pluginDir: active.dir, hooksPresent: await exists(resolve(active.dir, 'hooks.json')) };
  }
  const args = target === 'codex' ? ['plugin', 'list', '--marketplace', 'geppetto', '--json'] : ['plugin', 'list', '--json'];
  const command = learningCommand(target);
  if (!command) throw new Error(`Unable to find the ${target} CLI`);
  const result = run(command.executable, [...command.prefix, ...args], { cwd: root });
  if (result.status !== 0) throw new Error(`Unable to list ${target} plugins`);
  const inventory = JSON.parse(result.stdout);
  return target === 'codex'
    ? inventory.installed.find(plugin => plugin.pluginId === pluginId)
    : inventory.find(plugin => plugin.id === pluginId);
}

async function codexTrustStatus(root, registration, options) {
  const client = connectCodex({ cwd: root, ...options });
  try {
    await client.initialize();
    const inventory = await hookTrust(client, { project: root });
    const commands = registration?.commands ?? [];
    const hooks = inventory.hooks.filter(hook => registration
      ? samePath(hook.sourcePath, registration.source) && commands.includes(hook.command)
      : hook.pluginId === pluginId);
    if (registration && hooks.length !== commands.length) return false;
    return hooks.length > 0 && hooks.every(hook => hook.enabled && ['trusted', 'managed'].includes(hook.trustStatus));
  } finally {
    await client.close();
  }
}

async function github(path, signal = AbortSignal.timeout(8000)) {
  const response = await fetch(upstream + path, { signal });
  if (!response.ok) throw new Error(`Cannot check Geppetto upstream (HTTP ${response.status})`);
  return response.json();
}

const day = 86_400_000;

async function startupDiagnostic(root, home, epoch, phase) {
  const directory = resolve(home, '.geppetto');
  await mkdir(directory, { recursive: true });
  if (await claimFile(resolve(directory, 'update-' + phase + '-' + epoch + '.error'))) {
    await logHookEvent(root, { hook: 'updateCheck', status: 'error', phase, modelCalls: 0 });
  }
}

async function startupTrust(root, home, epoch, version, plugin, checkTrust) {
  const machine = await jsonFile(resolve(home, '.geppetto/machine.json'), {});
  const registration = machine.hooks?.codex;
  if (!plugin && !registration) return 'unknown';
  const key = createHash('sha256').update(JSON.stringify([root, version, plugin, registration])).digest('hex');
  const cache = resolve(home, '.geppetto', 'update-trust-' + key + '.json');
  const saved = await jsonFile(cache, {});
  if (saved.epoch === epoch) return saved.status;
  const lock = cache + '.' + epoch + '.lock';
  if (!await claimFile(lock)) return 'checking';
  try {
    const concurrent = await jsonFile(cache, {});
    if (concurrent.epoch === epoch) return concurrent.status;
    let status;
    try {
      status = await checkTrust(root, plugin || registration?.source === 'plugin' ? undefined : registration, { timeoutMs: 1000 })
        ? 'trusted' : 'approval required';
    } catch {
      status = 'unknown';
      await startupDiagnostic(root, home, epoch, 'trust');
    }
    await atomicJson(cache, { epoch, status });
    return status;
  } finally {
    await unlink(lock);
  }
}

async function latestVersion(signal) {
  const release = await github('/releases/latest', signal);
  const version = release.tag_name?.match(/^v(\d+\.\d+\.\d+)$/)?.[1];
  if (!version) throw new Error('Unexpected Geppetto release tag');
  return { version, tag: release.tag_name };
}

// Release tags and package manifests use three numeric components.
function olderVersion(installed, published) {
  if (!isNumericVersion(installed) || !isNumericVersion(published)) return false;
  const comparison = installed.split('.').map((part, i) => Number(part) - Number(published.split('.')[i]));
  return (comparison.find(difference => difference !== 0) ?? 0) < 0;
}

async function readUpdateNotice(root, { home = userHome(), now = Date.now, harness, checkTrust = codexTrustStatus } = {}) {
  const targets = ['claude', 'antigravity', 'opencode'].includes(harness) ? [harness]
    : harness === 'codex' ? ['codex', 'agents'] : ['claude', 'codex', 'agents', 'antigravity', 'opencode'];
  const local = await jsonFile(resolve(root, '.geppetto/install.json'), {});
  const user = root === home || !targets.some(name => local.installations?.[name]);
  const manifest = user ? await jsonFile(resolve(home, '.geppetto/install.json'), {}) : local;
  const target = targets.find(name => manifest.installations?.[name]);
  if (!target) return '';
  const epoch = Math.floor(now() / day);
  const cache = resolve(home, '.geppetto/update-status.json');
  const attempted = resolve(home, '.geppetto/update-attempt');
  let status;
  try { status = await jsonFile(cache, {}); }
  catch { await startupDiagnostic(root, home, epoch, 'cache'); status = {}; }
  if (status.epoch !== epoch && (await jsonFile(attempted, {})).epoch !== epoch) {
    await mkdir(dirname(cache), { recursive: true });
    const lock = resolve(home, '.geppetto', `update-attempt-${epoch}.lock`);
    if (await claimFile(lock, String(epoch))) {
      try {
        if ((await jsonFile(attempted, {})).epoch === epoch) return '';
        await atomicJson(attempted, { epoch });
        const signal = AbortSignal.timeout(2000);
        const release = await latestVersion(signal);
        status = { epoch, ...release, sha: await releaseCommit(release.tag, signal), scheduler: await schedulerSnapshot(home) };
        await atomicJson(cache, status);
      } catch {
        await startupDiagnostic(root, home, epoch, 'upstream');
      } finally {
        await unlink(lock);
      }
    }
  }
  if (status.epoch !== epoch) return '';
  const packageVersion = (await jsonFile(new URL('../../../package.json', import.meta.url), {})).version;
  const upgradeAvailable = olderVersion(packageVersion, status.version);
  // A cache from before installation cannot diagnose the current release's CI pin.
  const pinDrift = !user && !olderVersion(status.version, packageVersion) && await checkPin(root, status.sha, () => {});
  const maintenanceDrift = await machineDrift(user ? home : root, manifest.source, home, { log: () => {}, scheduler: status.scheduler ?? {} });
  const plugin = manifest.installations[target]?.plugin === true;
  const agStandaloneDrift = !plugin && target === 'antigravity'
    && !await antigravityStandaloneHooksHealthy(home, await jsonFile(resolve(home, '.geppetto/machine.json'), {}));
  const trust = !upgradeAvailable && (target === 'codex' || target === 'agents')
    ? await startupTrust(root, home, epoch, packageVersion, plugin, checkTrust) : 'trusted';
  const reasons = [olderVersion(manifest.source?.version, packageVersion) && 'adoption behind',
    pinDrift && 'project CI pin', maintenanceDrift && 'maintenance registration',
    agStandaloneDrift && 'Antigravity standalone hooks',
    !['trusted', 'checking'].includes(trust) && ('Codex hook trust: ' + trust)].filter(Boolean);
  if (!upgradeAvailable && !reasons.length) return '';
  const summary = upgradeAvailable ? 'Geppetto ' + status.version + ' is published.' : 'Geppetto installation needs repair (' + reasons.join(', ') + ').';
  return summary + ' Run node "' + installer + '" --check-update --target ' + target
    + (user ? ' --user' : ' --project "' + root + '"') + (plugin ? ' --plugin-hooks' : '') + ' before reconciling.';
}
export async function updateNotice(root, options) {
  try {
    return await readUpdateNotice(root, options);
  } catch {
    const { home = userHome(), now = Date.now } = options ?? {};
    try { await startupDiagnostic(root, home, Math.floor(now() / day), 'local'); }
    catch { console.error('Geppetto update notice failed to record its diagnostic.'); }
    return '';
  }
}

async function releaseCommit(tag, signal) {
  const { sha } = await github(`/commits/${tag}`, signal);
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('Unexpected Geppetto release commit');
  return sha;
}

async function projectCommit(sourceDir, tag) {
  if (sourceDir) {
    const release = await jsonFile(resolve(sourceDir, 'release-source.json'), {});
    if (typeof release?.commit === 'string' && /^[0-9a-f]{40}$/i.test(release.commit)) return release.commit.toLowerCase();
    if (await exists(resolve(sourceDir, '.git'))) {
      const head = run('git', ['rev-parse', 'HEAD'], { cwd: sourceDir });
      if (head.status === 0 && /^[0-9a-f]{40}$/.test(head.stdout.trim())) return head.stdout.trim();
    }
  }
  return releaseCommit(tag);
}

async function checkPin(root, releaseSha, log = console.log) {
  const config = await jsonFile(resolve(root, '.geppetto/config.json'), {});
  if (config.ci?.enabled === false) return false;
  const workflow = await readFile(resolve(root, '.github/workflows/pr-gate.yml'), 'utf8')
    .catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
  const pin = workflow.match(/^\s*repository: immagiov4\/Geppetto\s*\r?\n\s*ref: ([0-9a-f]{40})\s*$/im)?.[1];
  const matches = Boolean(pin && pin === releaseSha);
  log(`Project CI pin: ${matches ? 'current' : 'missing or outdated'}`);
  return !matches;
}
async function schedulerSnapshot(home, machine, execute) {
  machine ??= await jsonFile(resolve(home, '.geppetto/machine.json'), {});
  return Object.fromEntries(maintenanceJobs.map(name => [name, maintenanceRegistrationStatus(name, machine.jobs?.[name], { home, execute })]));
}
async function machineDrift(root, source, home = userHome(), { log = console.log, scheduler, execute } = {}) {
  const local = await jsonFile(resolve(root, '.geppetto/config.json'), {});
  const machine = await jsonFile(resolve(home, '.geppetto/machine.json'), {});
  if (machine.projects?.[machineProject(root)]?.opencode && Object.values(machine.projects).every(entries => Object.keys(entries).every(name => name === 'opencode'))) return false;
  const launcherPath = resolve(home, '.geppetto/bin/maintenance-launcher.mjs');
  const launcher = await exists(launcherPath) ? await readFile(launcherPath, 'utf8') : '';
  const sources = new Set([source?.path, ...Object.values(machine.projects ?? {}).flatMap(targets => Object.values(targets))]);
  const wrapperMissing = process.platform === 'win32' && Object.values(machine.jobs ?? {}).some(job => job.scheduler === 'windows-task-scheduler' && job.status === 'scheduled') && !await exists(resolve(home, '.geppetto/maintenance.vbs'));
  if (wrapperMissing) log('Windows maintenance entry point: missing maintenance.vbs');
  const launcherCurrent = !wrapperMissing && [...sources].some(path => typeof path === 'string' &&
    launcher.replaceAll('\r\n', '\n') === maintenanceLauncherText(home, { path }).replaceAll('\r\n', '\n'));
  log(`Maintenance launcher: ${launcherCurrent ? 'registered source matches' : 'missing or linked to a different source'}`);

  const memory = await memoryConfiguration(root, home);
  const registryPath = memory?.localPath && resolve(memory.localPath, 'jobs.md');
  const registry = registryPath && await exists(registryPath) ? parseJobRegistry(await readFile(registryPath, 'utf8')) : [];
  const schedule = scheduler ?? await schedulerSnapshot(home, machine, execute);
  let drift = !launcherCurrent;
  for (const name of maintenanceJobs) {
    const job = machine.jobs?.[name];
    const owner = job?.status === 'scheduled-elsewhere' ? job.machine : hostname();
    const registered = !registryPath || registry.some(row => row.job === name && row.machine === owner && row.scheduler === job?.scheduler && row.cadence === job?.cadence);
    const schedulerMissing = ['missing', 'disabled', 'action differs', 'cadence differs'].includes(schedule[name]);
    const scheduled = ['scheduled', 'scheduled-elsewhere'].includes(job?.status) && registered && !schedulerMissing;
    if (schedulerMissing) log(`${name}: native registration ${schedule[name]}`);
    const antigravityOnly = Object.keys(machine.hooks ?? {}).length > 0 && Object.keys(machine.hooks).every(name => name === 'antigravity');
    const expectedUnscheduled = antigravityOnly && job?.status === 'needs-scheduler' && !job.scheduler;
    const disabled = !job || job.status === 'disabled' || job.status === 'scheduled-elsewhere' || expectedUnscheduled;
    const healthy = local.maintenance?.enabled === false ? disabled : (scheduled || expectedUnscheduled);
    log(`${name}: ${job?.status ?? 'missing'}${registered ? '' : ' (registry entry missing or different)'}`);
    drift ||= !healthy;
  }
  return drift;
}
export async function checkUpdate({ root, target, user, manifest, plugin, shellQuote, execute, home = userHome(), sourceDir }) {
  const { version, tag } = sourceDir ? await profileReference([], resolve(sourceDir)) : await latestVersion();
  console.log((sourceDir ? 'Pinned Geppetto: ' : 'Published Geppetto: ') + version);

  const installedVersion = manifest.installations[target] ? manifest.source?.version : undefined;
  console.log(`Adoption (${target}): ${installedVersion ?? 'missing'}`);
  const bundled = await jsonFile(resolve(installer, '../../../../package.json'), {});
  const harness = target === 'agents' ? 'codex' : target;
  const profiles = await discoverProfiles(home, plugin && harness, Object.keys(manifest.installations).length ? manifest.source?.path : undefined);
  let active, inventoryError, installed, pluginDisabled = false;
  if (plugin) {
    active = activeProfile(profiles, harness, manifest.source?.path, home);
    pluginDisabled = active?.status === 'disabled';
    try {
      if (!pluginDisabled) installed = await installedPlugin(harness, root, active);
      if (active && harness !== 'antigravity' && isNumericVersion(installed?.version) && installed.version !== active.version) {
        const dir = resolve(dirname(active.dir), installed.version);
        if (await exists(dir)) Object.assign(active, await profileReference([], dir), { version: installed.version, status: undefined, detail: undefined });
        else Object.assign(active, { dir, version: undefined, status: 'missing', detail: undefined });
      }
      if (active && !active.status && !installed) active.status = 'missing';
      if (installed && (harness === 'codex' ? !installed.enabled : installed.enabled === false)) {
        pluginDisabled = true;
        if (active) active.status = 'disabled';
        installed = undefined;
      }
    } catch (error) {
      if (!active) throw error;
      inventoryError = error;
      active.status = 'inaccessible';
      active.detail = error.message;
    }
  }
  const profileStatus = await verifyProfiles(profiles, {
    release: version, fallbackSource: manifest.source?.path,
    source: sourceDir ? resolve(sourceDir) : bundled.version === version ? resolve(dirname(installer), '../../..') : undefined });
  if ((!sourceDir && olderVersion(version, bundled.version)) || olderVersion(version, installedVersion)) {
    console.log(sourceDir ? 'The pinned release is older than this installation.' : 'The published release is older than this installation. Recheck after the matching package is published.');
    return profileStatus;
  }
  const commit = user ? null : await projectCommit(sourceDir, tag ?? 'v' + version);
  const pinDrift = commit && await checkPin(root, commit);
  const maintenanceDrift = installedVersion && await machineDrift(root, manifest.source, home, { execute });
  const drift = (!installedVersion || olderVersion(installedVersion, version)) || pinDrift || maintenanceDrift;
  let installPlugin = false;
  let repairPlugin = false;
  let repairTrust = false;
  let repairStandaloneHooks = false;
  if (inventoryError) console.log(`Plugin (${target}): inaccessible (${inventoryError.message})`);
  else if (pluginDisabled) console.log(`Plugin (${target}): disabled`);
  else if (plugin) {
    console.log(`Plugin (${target}): ${installed?.version ?? 'missing'}`);
    installPlugin = !installed;
    repairPlugin = !installed || olderVersion(installed.version, version);
    if (harness === 'antigravity' && installed && !installed.hooksPresent) {
      console.log(`Plugin hooks (${target}): missing hooks.json in ${installed.pluginDir}`);
      repairPlugin = true;
    }
    if (harness === 'codex' && installed) {
      repairTrust = !await codexTrustStatus(root);
      console.log(`Codex hook trust: ${repairTrust ? 'approval required' : 'trusted'}`);
    }
  }
  if (!plugin && harness === 'codex' && installedVersion) {
    const machine = await jsonFile(resolve(home, '.geppetto/machine.json'), {});
    const registration = machine.hooks?.codex;
    repairTrust = !registration || !await codexTrustStatus(root, registration.source === 'plugin' ? undefined : registration);
    console.log(`Codex hook trust: ${repairTrust ? 'approval required' : 'trusted'}`);
  }
  if (harness === 'opencode' && installedVersion) {
    const { drift } = await openCodeStatus(root, user);
    repairStandaloneHooks = drift.length > 0;
    console.log('OpenCode installation (activation unverified): ' + (drift.join(', ') || 'current'));
  }
  if (!plugin && harness === 'antigravity' && installedVersion) {
    const machine = await jsonFile(resolve(home, '.geppetto/machine.json'), {});
    repairStandaloneHooks = !await antigravityStandaloneHooksHealthy(home, machine);
    console.log(`Antigravity standalone hooks: ${repairStandaloneHooks ? 'missing or outdated' : 'current'}`);
  }
  if (repairPlugin) {
    if (!profileStatus) console.error(`Geppetto plugin (${target}) needs repair in ${active?.dir ?? root} (installed: ${installed?.version ?? 'missing'}, target: ${version}).`);
    const dir = installed?.pluginDir ?? (harness === 'antigravity' ? active?.dir : undefined);
    const [refresh, update] = dir
      ? [installed && `git -C ${shellQuote(dir)} pull --ff-only`, `Reinstall or update ${dir} from the published release`]
      : pluginRepair[harness];
    if (refresh) console.log(refresh);
    console.log(target === 'claude' && installPlugin ? 'claude plugin install geppetto@geppetto' : update);
  }
  if (drift || repairPlugin || repairTrust || repairStandaloneHooks) {
    const checkout = `geppetto-${version}`;
    const installPath = shellQuote(sourceDir ? resolve(sourceDir, 'skills/geppetto-adopt/scripts/install.mjs')
      : bundled.version === version ? installer : `${checkout}/skills/geppetto-adopt/scripts/install.mjs`);
    if (!sourceDir && bundled.version !== version) console.log(`git clone --branch ${tag} https://github.com/immagiov4/Geppetto.git ${checkout}`);
    const scope = user ? '--user' : `--project ${shellQuote(root)}`;
    console.log(`Reconcile with: node ${installPath} --target ${target} ${scope}${plugin ? ' --plugin-hooks' : ''}${commit ? ` --gate-sha ${commit}` : ''}`);
  }
  return profileStatus || Number(repairPlugin);
}
