import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { markdownLines } from '../skills/geppetto-adopt/scripts/gate-sections.mjs';
export const manifests = ['package.json', 'plugin.json', '.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', '.codex-plugin/plugin.json', '.agents/plugins/marketplace.json'];
const versionOf = (doc, file) => {
  const version = file.includes('marketplace.json') ? doc.plugins?.find(p => p.name === 'geppetto')?.version : doc.version;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${file}: expected x.y.z version`);
  return version;
};
export function versions(revision, { tolerateMissing = false, root = '.' } = {}) {
  const result = [];
  for (const file of manifests) {
    let raw;
    try {
      raw = revision !== undefined
        ? execFileSync('git', ['show', `${revision}:${file}`], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        : readFileSync(resolve(root, file), 'utf8');
    } catch (error) {
      if (tolerateMissing && revision !== undefined) continue;
      throw error;
    }
    result.push([file, versionOf(JSON.parse(raw), file)]);
  }
  return result;
}
export function checkChangelog(version, { root = '.', revision } = {}) {
  let raw;
  try {
    raw = revision !== undefined
      ? execFileSync('git', ['show', `${revision}:CHANGELOG.md`], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8');
  } catch {
    return `CHANGELOG.md is missing (expected a "## ${version}" section)`;
  }
  const heading = new RegExp(`^##\\s+${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`);
  const rawLines = raw.replace(/\r\n?/g, '\n').split('\n');
  const lines = markdownLines(raw);
  const start = lines.findIndex(line => heading.test(line.trim()));
  if (start === -1) return `CHANGELOG.md is missing a "## ${version}" section`;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^#{1,2}\s/.test(lines[i])) break;
    if (rawLines[i]?.trim()) return null;
  }
  return `CHANGELOG.md "## ${version}" section is empty`;
}
export function bump(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Expected version x.y.z');
  for (const file of manifests) {
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    if (file.includes('marketplace.json')) doc.plugins.find(p => p.name === 'geppetto').version = version;
    else doc.version = version;
    writeFileSync(file, JSON.stringify(doc, null, 2) + '\n');
  }
}
