import { mkdir, mkdtemp, readFile, rename, rm, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { exists, gitOutput, jsonFile, rejectSymlinks, userHome } from './common.mjs';
import { learningCommand } from './learn-runner.mjs';
import { redact } from './signal.mjs';
import { installedCopyMatches, proposeUpgrade, upgradeEnabled } from './weekly-upgrade.mjs';

export const installTimeout = 2 * 60_000;

async function releaseSource(home, cwd, version, merged, execute) {
  const releases = resolve(home, '.geppetto/releases'), destination = resolve(releases, version);
  await rejectSymlinks(destination);
  if (await exists(destination)) {
    if ((await jsonFile(resolve(destination, 'release-source.json'), {})).commit !== merged) throw new Error('The local release source has a different revision.');
    return destination;
  }
  await mkdir(releases, { recursive: true });
  const temporary = await mkdtemp(resolve(releases, 'staging-'));
  try {
    const archive = resolve(temporary, 'source.tar');
    execute('git', ['archive', '--format=tar', `--output=${archive}`, merged], cwd, installTimeout);
    execute('tar', ['-xf', archive, '-C', temporary], cwd, installTimeout);
    await unlink(archive);
    const { atomicJson } = await import('./common.mjs');
    await atomicJson(resolve(temporary, 'release-source.json'), { commit: merged });
    await rename(temporary, destination);
    return destination;
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

export async function installWeeklyRelease({ cwd, version, merged, execute, home = userHome(), resolveRemote, record }) {
  const plugin = 'geppetto@geppetto';
  const manifest = await jsonFile(resolve(home, '.geppetto/install.json'), {});
  const machine = await jsonFile(resolve(home, '.geppetto/machine.json'), {});
  const projects = [];
  for (const [project, targets] of Object.entries(machine.projects ?? {})) {
    if (resolve(project) === resolve(home)) continue;
    const local = await jsonFile(resolve(project, '.geppetto/install.json'), {});
    const owners = Object.keys(local.installations ?? {}).filter(target => targets[target]);
    if (owners.length) projects.push({ project, local, owners });
  }
  const installs = [], checks = [];
  let pluginSource, release;
  const reference = () => release ??= releaseSource(home, cwd, version, merged, execute);
  for (const target of ['antigravity', 'claude', 'codex', 'agents', 'opencode']) {
    const harness = target === 'agents' ? 'codex' : target;
    const userAhead = /^\d+\.\d+\.\d+$/.test(manifest.source?.version ?? '') &&
      manifest.source.version.localeCompare(version, 'en', { numeric: true }) > 0;
    const installed = userAhead ? undefined : manifest.installations?.[target];
    const projectInstallations = projects.filter(({ local, owners }) => owners.includes(target) && local.installations[target].plugin);
    if (!installed && !projectInstallations.length) continue;
    let source;
    if (!installed?.plugin && !projectInstallations.length) {
      source = await reference();
    } else if (target === 'antigravity') {
      source = resolve(home, '.gemini/config/plugins/geppetto');
      if (!await exists(source)) throw new Error('The registered Antigravity plugin checkout is missing.');
      const git = args => gitOutput(source, args, { timeout: installTimeout, detail: false });
      if (git(['status', '--porcelain', '--untracked-files=no'])) throw new Error('The Antigravity plugin checkout has local edits.');
      git(['fetch', '--no-tags', 'origin', merged]);
      git(['merge', '--ff-only', merged]);
      if (git(['rev-parse', 'HEAD']) !== merged) throw new Error('The Antigravity plugin does not match the release.');
    } else {
      const command = learningCommand(harness);
      if (!command) throw new Error(`The registered ${target} plugin CLI is unavailable.`);
      const invoke = args => execute(command.executable, [...command.prefix, ...args], cwd, installTimeout);
      invoke(target === 'claude' ? ['plugin', 'marketplace', 'update', 'geppetto'] : ['plugin', 'marketplace', 'upgrade', 'geppetto']);
      invoke(target === 'claude' ? ['plugin', 'update', plugin] : ['plugin', 'add', plugin]);
      const toolHome = (harness === 'codex' ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR) || resolve(home, '.' + harness);
      source = resolve(toolHome, 'plugins/cache/geppetto/geppetto', version);
    }
    if ((await jsonFile(resolve(source, 'plugin.json'), {})).version !== version) throw new Error(`${target} did not install Geppetto ${version}.`);
    if (installed?.plugin || projectInstallations.length) pluginSource ??= source;
    installs.push({ target, harness, installed, projectInstallations, source });
  }
  // Any installer can approve Codex hooks, so finish all plugin updates first.
  for (const { target, harness, installed, projectInstallations, source } of installs) {
    if (installed) {
      const userSource = installed.plugin ? source : await reference();
      const args = [resolve(userSource, 'skills/geppetto-adopt/scripts/install.mjs'), '--target', target, '--user', ...(installed.plugin ? ['--plugin-hooks'] : [])];
      execute(process.execPath, args, cwd, installTimeout);
      const supportsSource = (await readFile(args[0], 'utf8').catch(() => '')).includes("'--source'");
      checks.push([...args, '--check-update', ...(supportsSource ? ['--source', await reference()] : [])]);
    }
    if (harness === 'codex' && !installed?.plugin && projectInstallations.length) {
      const { approveCodexHooks } = await import('./install.mjs');
      for (const { project } of projectInstallations) {
        if (await approveCodexHooks(project, { path: source }, { source: 'plugin' }) !== 0) throw new Error('The registered Codex project plugin could not be activated.');
      }
    }
  }

  // A stale plugin cannot reliably check its own files or provide the verifier.
  if (pluginSource) {
    const source = await reference();
    checks.unshift([resolve(import.meta.dirname, 'update-check.mjs'), '--verify', '--source', source]);
  }
  for (const args of checks) execute(process.execPath, args, cwd, installTimeout);

  const upgrades = [];
  for (const { project, local, owners } of projects) {
    const targets = owners.filter(target => !local.installations[target].plugin);
    if (!targets.length || !await upgradeEnabled(project)) continue;
    const installed = local.source?.version;
    let result;
    try {
      if (/^\d+\.\d+\.\d+$/.test(installed ?? '') && installed.localeCompare(version, 'en', { numeric: true }) >= 0) {
        result = { acceptance: await installedCopyMatches(project, local, targets) ? 'installed' : 'local-changes' };
      } else {
        const source = await reference();
        result = await proposeUpgrade({ project, manifest: local, target: targets[0], version, merged, source, execute, resolveRemote });
      }
    } catch (error) {
      result = { acceptance: 'failed', reason: redact(error.message) };
    }
    for (const target of targets) upgrades.push({ project, target, installed, proposed: version, ...result });
    await record?.(upgrades);
  }
  return upgrades;
}
