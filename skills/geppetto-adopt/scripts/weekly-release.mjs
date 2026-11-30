import { mkdir, mkdtemp, rename, rm, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { exists, gitOutput, jsonFile, rejectSymlinks, userHome } from './common.mjs';
import { learningCommand } from './learn-runner.mjs';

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

export async function installWeeklyRelease({ cwd, version, merged, execute }) {
  const home = userHome(), plugin = 'geppetto@geppetto';
  const manifest = await jsonFile(resolve(home, '.geppetto/install.json'), {});
  const machine = await jsonFile(resolve(home, '.geppetto/machine.json'), {});
  for (const target of ['claude', 'codex', 'antigravity']) {
    const installed = manifest.installations?.[target];
    const projectInstallations = [];
    for (const [project, targets] of Object.entries(machine.projects ?? {})) {
      if (!targets[target] || resolve(project) === resolve(home)) continue;
      const local = (await jsonFile(resolve(project, '.geppetto/install.json'), {})).installations?.[target];
      if (local) projectInstallations.push({ project, plugin: local.plugin });
    }
    if (!installed && !projectInstallations.length) continue;
    let source;
    if (!installed?.plugin && !projectInstallations.some(item => item.plugin)) {
      source = await releaseSource(home, cwd, version, merged, execute);
    } else if (target === 'antigravity') {
      source = resolve(home, '.gemini/config/plugins/geppetto');
      if (!await exists(source)) throw new Error('The registered Antigravity plugin checkout is missing.');
      const git = args => gitOutput(source, args, { timeout: installTimeout, detail: false });
      if (git(['status', '--porcelain', '--untracked-files=no'])) throw new Error('The Antigravity plugin checkout has local edits.');
      git(['fetch', '--no-tags', 'origin', merged]);
      git(['merge', '--ff-only', merged]);
      if (git(['rev-parse', 'HEAD']) !== merged) throw new Error('The Antigravity plugin does not match the release.');
    } else {
      const command = learningCommand(target);
      if (!command) throw new Error(`The registered ${target} plugin CLI is unavailable.`);
      const invoke = args => execute(command.executable, [...command.prefix, ...args], cwd, installTimeout);
      invoke(target === 'claude' ? ['plugin', 'marketplace', 'update', 'geppetto'] : ['plugin', 'marketplace', 'upgrade', 'geppetto']);
      invoke(target === 'claude' ? ['plugin', 'update', plugin] : ['plugin', 'add', plugin]);
      const toolHome = target === 'codex' && process.env.CODEX_HOME || resolve(home, '.' + target);
      source = resolve(toolHome, 'plugins/cache/geppetto/geppetto', version);
    }
    if ((await jsonFile(resolve(source, 'plugin.json'), {})).version !== version) throw new Error(`${target} did not install Geppetto ${version}.`);
    if (installed) {
      const userSource = installed.plugin ? source : await releaseSource(home, cwd, version, merged, execute);
      const args = [resolve(userSource, 'skills/geppetto-adopt/scripts/install.mjs'), '--target', target, '--user', ...(installed.plugin ? ['--plugin-hooks'] : [])];
      execute(process.execPath, [...args, '--check-update'], cwd, installTimeout);
      execute(process.execPath, args, cwd, installTimeout);
    }
    if (target === 'codex' && !installed?.plugin && projectInstallations.some(item => item.plugin)) {
      const { approveCodexHooks } = await import('./install.mjs');
      for (const { project, plugin } of projectInstallations) {
        if (plugin && await approveCodexHooks(project, { path: source }, { source: 'plugin' }) !== 0) throw new Error('The registered Codex project plugin could not be activated.');
      }
    }
    if (projectInstallations.some(item => !item.plugin)) throw new Error(`Standalone ${target} project copies require their project update flow.`);
  }
}
