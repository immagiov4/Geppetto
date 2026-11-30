import { resolve } from 'node:path';
import { exists, gitOutput, jsonFile, userHome } from './common.mjs';
import { learningCommand } from './learn-runner.mjs';

const installTimeout = 2 * 60_000;

export async function installWeeklyRelease({ cwd, version, merged, execute }) {
  const home = userHome(), plugin = 'geppetto@geppetto';
  const manifest = await jsonFile(resolve(home, '.geppetto/install.json'), {});
  for (const target of ['claude', 'codex', 'antigravity']) {
    const installed = manifest.installations?.[target];
    if (!installed) continue;
    let source;
    if (target === 'antigravity') {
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
    const args = [resolve(source, 'skills/geppetto-adopt/scripts/install.mjs'), '--target', target, '--user', '--plugin-hooks'];
    execute(process.execPath, [...args, '--check-update'], cwd, installTimeout);
    execute(process.execPath, args, cwd, installTimeout);
  }
}
