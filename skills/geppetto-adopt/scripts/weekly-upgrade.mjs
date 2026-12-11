import { openCodeStatus } from './opencode.mjs';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { atomicJson, contained, exists, jsonFile, rejectSymlinks } from './common.mjs';

export async function upgradeEnabled(project) {
  const config = resolve(project, '.geppetto/config.json');
  await rejectSymlinks(config);
  return (await jsonFile(config, {})).weekly?.upgradePullRequest === true;
}

// The manifest can survive a checkout that restores older skill files.
export async function installedCopyMatches(project, manifest, targets) {
  for (const target of targets) {
    if (target === 'opencode') {
      if ((await openCodeStatus(project, false))?.status !== 'present') return false;
      continue;
    }
    const skills = Object.entries(manifest.installations[target].files).filter(([path]) => /^(?:\.agents|\.claude)\/skills\//.test(path));
    if (!skills.length) return false;
    for (const [path, expected] of skills) {
      const file = resolve(project, path);
      if (!contained(project, file)) return false;
      await rejectSymlinks(file);
      if (!await exists(file) || createHash('sha256').update(await readFile(file)).digest('hex') !== expected) return false;
    }
  }
  return true;
}

export function setWeeklyIdentity(git, project) {
  for (const [key, fallback] of [['user.name', 'Geppetto'], ['user.email', 'weekly@geppetto.invalid']]) {
    git(['config', '--local', key, git(['config', '--default', fallback, '--get', key], project)]);
  }
}

/** One PR updates all owners of the project copy. Only a local installation can complete delivery. */
export async function proposeUpgrade({ project, manifest, target, version, merged, source, execute, resolveRemote }) {
  const remote = resolveRemote(project);
  if (!remote.repository) throw new Error('Standalone upgrades require a GitHub origin.');
  const branch = 'weekly/geppetto-' + version;
  const temporary = await mkdtemp(resolve(source, '../upgrade-'));
  const checkout = resolve(temporary, 'checkout');
  const git = (args, cwd = checkout) => execute('git', ['-c', 'core.hooksPath=' + resolve(temporary, 'no-hooks'), ...args], cwd, 30_000);
  const gh = args => execute('gh', [...args, '--repo', remote.repository], temporary, 30_000);
  try {
    git(['clone', '--no-local', '--no-checkout', '--filter=blob:none', '--single-branch', '--branch', remote.defaultBranch, '--', remote.url, checkout], temporary);
    git(['checkout', '--detach', remote.base]);
    if (!await upgradeEnabled(checkout)) return { acceptance: 'disabled' };
    const matches = JSON.parse(gh(['pr', 'list', '--head', branch, '--base', remote.defaultBranch, '--state', 'all', '--json', 'url,state,headRefOid,isCrossRepository,baseRefName']));
    if (matches.length > 1) throw new Error('Multiple pull requests own this upgrade.');
    const [existing] = matches;
    if (existing && (existing.isCrossRepository || existing.baseRefName !== remote.defaultBranch || !/^[a-f0-9]{40}$/.test(existing.headRefOid))) {
      throw new Error('The upgrade pull request has an unexpected source or destination.');
    }

    const checkParent = head => {
      git(['fetch', '--no-tags', 'origin', head]);
      const [, parent, extra] = git(['rev-list', '--parents', '-1', head]).split(' ');
      if (!parent || extra) throw new Error('Expected a single upgrade commit.');
      git(['merge-base', '--is-ancestor', parent, remote.base]);
      return parent;
    };
    // Reproduce the original proposal even when the default branch has advanced.
    if (existing) git(['checkout', '--detach', checkParent(existing.headRefOid)]);
    // Ownership is machine-local. Never stage the seed, even in projects missing the ignore rule.
    const state = resolve(checkout, '.geppetto/install.json');
    await rejectSymlinks(state);
    if (await exists(state)) throw new Error('The project tracks a machine-local installation manifest.');
    await atomicJson(state, manifest, { mode: 0o600 });
    execute(process.execPath, [resolve(source, 'skills/geppetto-adopt/scripts/install.mjs'), '--project', checkout,
      '--target', target, '--gate-sha', merged, '--project-files-only'], checkout, 120_000);
    const updated = await jsonFile(state);
    if (updated.source.version !== version) throw new Error('The proposed project version differs from the release.');
    await rm(state);
    git(['add', '-A', '--', '.']);
    // Adoption can track a skill directory that the host ignores for new files.
    const managed = new Set(Object.values(updated.installations).flatMap(entry => Object.keys(entry.files)));
    for (const name of git(['ls-files', '-z', '--others', '--ignored', '--exclude-standard']).split('\0')) {
      if (managed.has(name) && !name.startsWith('.geppetto/')) git(['add', '--force', '--', name]);
    }
    if (existing) {
      if (git(['rev-parse', existing.headRefOid + '^{tree}']) !== git(['write-tree'])) throw new Error('The pull request differs from the proposed upgrade.');
      return { pr: existing.url, acceptance: existing.state.toLowerCase() };
    }
    if (!git(['diff', '--cached', '--name-only'])) return { acceptance: 'awaiting-install' };
    git(['diff', '--cached', '--check']);
    const ref = 'refs/heads/' + branch;
    const previous = git(['ls-remote', '--heads', 'origin', ref]).split('\t')[0];
    if (previous) {
      checkParent(previous);
      if (git(['rev-parse', previous + '^{tree}']) !== git(['write-tree'])) throw new Error('The upgrade branch has different contents.');
    } else {
      setWeeklyIdentity(git, project);
      git(['commit', '-m', 'Update Geppetto to ' + version]);
      git(['push', 'origin', 'HEAD:' + ref]);
    }
    const body = '## Problem\n\nThe standalone project copy is behind Geppetto ' + version +
      '.\n\n## Approach\n\nRefresh the managed project files from ' + merged +
      '.\n\n## Verification\n\nThe installer checked ownership and the proposed version. Review the diff and run project checks before merging.' +
      '\n\n## Inspectability\n\nAfter merging, update the local installation and check its version in .geppetto/install.json.';
    const pr = gh(['pr', 'create', '--head', branch, '--base', remote.defaultBranch, '--title', 'Update Geppetto to ' + version, '--body', body]);
    return { pr, acceptance: 'open' };
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
