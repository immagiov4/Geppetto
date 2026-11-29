import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
export const manifests = ['package.json', 'plugin.json', '.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', '.codex-plugin/plugin.json', '.agents/plugins/marketplace.json'];
const GIT_SHOW_MAX_BUFFER = 64 * 1024 * 1024;
const SEMVER = /^\d+\.\d+\.\d+$/;
const versionOf = (doc, file, { strict = true } = {}) => {
  const version = file.includes('marketplace.json') ? doc?.plugins?.find(p => p.name === 'geppetto')?.version : doc?.version;
  if (!strict) return typeof version === 'string' ? version : null;
  if (typeof version !== 'string' || !SEMVER.test(version)) {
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
function parseChangelogHeadings(raw) {
  const rawLines = raw.replace(/\r\n?/g, '\n').split('\n');
  const visible = [];
  const headings = [];
  let fence = null;
  let comment = false;
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const fenceMatch = line.match(/^(?: {0,3}|(?: {0,3}(?:[-+*]|\d+[.)])[ \t]+))(`{3,}|~{3,})(.*)$/);
    if (fence) {
      const closeMatch = line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/);
      if (closeMatch && closeMatch[1][0] === fence[0] && closeMatch[1].length >= fence.length) fence = null;
      visible.push('');
      continue;
    }
    if (!comment && fenceMatch && !(fenceMatch[1][0] === '`' && fenceMatch[2].includes('`'))) {
      fence = fenceMatch[1];
      visible.push('');
      continue;
    }
    let text = '';
    for (let j = 0; j < line.length;) {
      if (comment) {
        const end = line.indexOf('-->', j);
        if (end < 0) break;
        comment = false;
        j = end + 3;
      } else {
        const start = line.indexOf('<!--', j);
        if (start < 0) { text += line.slice(j); break; }
        text += line.slice(j, start);
        comment = true;
        j = start + 4;
      }
    }
    visible.push(text);
  }
  for (let i = 0; i < visible.length; i += 1) {
    const line = visible[i];
    const atx = line.match(/^ {0,3}(#{1,2})(?:[ \t]+(.+?)(?:[ \t]+#*)?|[ \t]*)$/);
    if (atx) {
      headings.push({ level: atx[1].length, title: (atx[2] ?? '').trim(), line: i, start: i + 1 });
    } else if (
      line.trim() &&
      !/^(?: {4}|\t| {0,3}(?:[-+*]|\d+[.)])[ \t]| {0,3}>)/.test(line) &&
      /^ {0,3}(?:=+|-+)[ \t]*$/.test(visible[i + 1] ?? '')
    ) {
      headings.push({ level: visible[i + 1].trim()[0] === '=' ? 1 : 2, title: line.trim(), line: i, start: i + 2 });
      i += 1;
    }
  }
  return { rawLines, visible, headings };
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
  const { visible, headings } = parseChangelogHeadings(raw);
  const matches = headings.filter(h => h.level === 2 && h.title === version);
  if (!matches.length) return `CHANGELOG.md is missing a "## ${version}" section`;
  for (const heading of matches) {
    const end = headings.find(h => h.line > heading.line && h.level <= 2)?.line ?? visible.length;
    if (visible.slice(heading.start, end).some(line => line.trim())) return null;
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
