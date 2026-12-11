import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { contained, jsonFile, rejectSymlinks } from './common.mjs';

export const openCodeRoot = user => user ? '.config/opencode' : '.opencode';
export const openCodePlugin = user => openCodeRoot(user) + '/plugins/geppetto.js';

// A matching local installation cannot prove that OpenCode enabled this plugin.
export async function openCodeStatus(root, user) {
  const manifest = await jsonFile(resolve(root, '.geppetto/install.json'), {});
  const entry = manifest.installations?.opencode;
  if (!entry) return null;
  const dir = openCodeRoot(user), plugin = openCodePlugin(user);
  const files = entry.files ?? {}, skills = dir + '/skills/';
  const paths = new Set([plugin, skills + 'geppetto-adopt/SKILL.md', ...Object.keys(files).filter(path => path.startsWith(skills))]);
  const drift = [];
  for (const path of paths) {
    const file = resolve(root, path);
    if (!contained(resolve(root, dir), file)) { drift.push(path); continue; }
    try {
      await rejectSymlinks(file);
      if (createHash('sha256').update(await readFile(file)).digest('hex') !== files[path]) drift.push(path);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      drift.push(path);
    }
  }
  return { scope: user ? 'user' : 'project', version: manifest.source?.version, status: drift.length ? 'drift' : 'present', drift: drift.sort(), activation: 'unverified' };
}
