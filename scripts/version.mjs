import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { markdownLines, markdownHeadings } from '../skills/geppetto-adopt/scripts/gate-sections.mjs';
export const manifests = ['package.json', 'plugin.json', '.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', '.codex-plugin/plugin.json', '.agents/plugins/marketplace.json'];
const GIT_SHOW_MAX_BUFFER = 64 * 1024 * 1024;
const SEMVER = /^\d+\.\d+\.\d+$/;
const versionOf = (doc, file, { strict = true } = {}) => {
  const version = file.includes('marketplace.json') ? doc?.plugins?.find(p => p.name === 'geppetto')?.version : doc?.version;
  if (typeof version !== 'string' || (strict && !SEMVER.test(version))) {
    const error = new Error(`${file}: expected x.y.z version`);
    error.file = file;
    throw error;
  }
  return version;
};
export function versions(revision, { tolerateMissing = false, root = '.', strict = true } = {}) {
  const result = [];
  for (const file of manifests) {
    let raw;
    try {
      raw = revision !== undefined
        ? execFileSync('git', ['show', `${revision}:${file}`], { cwd: root, maxBuffer: GIT_SHOW_MAX_BUFFER, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        : readFileSync(resolve(root, file), 'utf8');
    } catch (error) {
      if (tolerateMissing && revision !== undefined) continue;
      error.file = file;
      throw error;
    }
    let doc;
    try {
      doc = JSON.parse(raw);
    } catch (error) {
      const wrapped = new Error(`${file}: ${error.message}`);
      wrapped.file = file;
      throw wrapped;
    }
    result.push([file, versionOf(doc, file, { strict })]);
  }
  return result;
}
export function checkChangelog(version, { root = '.', revision } = {}) {
  let raw;
  try {
    raw = revision !== undefined
      ? execFileSync('git', ['show', `${revision}:CHANGELOG.md`], { cwd: root, maxBuffer: GIT_SHOW_MAX_BUFFER, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8');
  } catch (error) {
    const missing = error?.code === 'ENOENT' || (revision !== undefined && error?.status === 128);
    if (missing) return `CHANGELOG.md is missing (expected a "## ${version}" section)`;
    return `Cannot read CHANGELOG.md: ${error.message}`;
  }
  const normalized = raw.replace(/\r\n?/g, '\n');
  const lines = markdownLines(normalized);
  const contentLines = markdownLines(normalized, { keepCode: true });
  const headings = markdownHeadings(lines);
  const matches = headings.filter(h => h.level === 2 && h.title.trim() === version);
  if (!matches.length) return `CHANGELOG.md is missing a "## ${version}" section`;
  for (const heading of matches) {
    const end = headings.find(h => h.line > heading.line && h.level <= 2)?.line ?? lines.length;
    const hasContent = contentLines
      .slice(heading.start, end)
      .some(line => line.trim() && !/^ {0,3}(?:`{3,}|~{3,})[^\n]*$/.test(line));
    if (hasContent) return null;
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
