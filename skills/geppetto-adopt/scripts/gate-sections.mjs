import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { resolve, sep, matchesGlob } from 'node:path';
import { cli, isMain, parseArgs, UsageError, defaultConfig, jsonFile, exists, filesUnder } from './common.mjs';
// Preserve line numbers while removing fenced examples and HTML comments.
export function markdownLines(text, { keepCode = false } = {}) {
  let fence = null;
  let comment = false;
  return text.replace(/\r\n/g, '\n').split('\n').map(line => {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      return keepCode ? line : '';
    }
    if (!comment && marker && !(marker[1][0] === '`' && marker[2].includes('`'))) { fence = marker[1]; return keepCode ? line : ''; }
    let visible = '';
    for (let i = 0; i < line.length;) {
      if (comment) { const end = line.indexOf('-->', i); if (end < 0) break; comment = false; i = end + 3; }
      else { const start = line.indexOf('<!--', i); if (start < 0) { visible += line.slice(i); break; } visible += line.slice(i, start); comment = true; i = start + 4; }
    }
    return visible;
  });
}
export function markdownHeadings(lines) {
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const atx = lines[i].match(/^ {0,3}(#{1,6})(?:\s+(.+?)\s*#*\s*|\s*)$/);
    if (atx) found.push({ title: atx[2] ?? '', level: atx[1].length, line: i, start: i + 1 });
    else if (lines[i].trim() && !/^ {4}|^\t/.test(lines[i]) && /^ {0,3}(=+|-+)\s*$/.test(lines[i + 1] ?? '')) {
      found.push({ title: lines[i].trim(), level: lines[i + 1].trim()[0] === '=' ? 1 : 2, line: i, start: i + 2 }); i++;
    }
  }
  return found;
}
export const placeholderReason = text => !/[\p{L}\p{N}]/u.test(text.replace(/[*_`#>]/g, '')) || /^(?:not applicable(?:[\s\p{P}]+because)?|n\/a|tbd|none|ok|no)\b[\s\p{P}]*$/iu.test(text.replace(/[*_`#>]/g, '').trim());
const headingIdentity = title => title.replace(/^(?:👁\uFE0F?|🧪|⚠\uFE0F?)\s+/u, '').toLowerCase();
export function checkSections(text, required, file = '<stdin>') {
  const lines = markdownLines(text);
  const contentLines = markdownLines(text, { keepCode: true });
  const sections = markdownHeadings(lines);
  const errors = [];
  const diagnostics = sections.filter(h => h.level === 2 && ['inspectability', 'observability'].includes(headingIdentity(h.title)));
  const canonical = required.some(title => headingIdentity(title) === 'inspectability') ||
    diagnostics.some(h => headingIdentity(h.title) === 'inspectability');
  if (canonical && diagnostics.length > 1) errors.push(`${file}:${diagnostics[1].line + 1}: Combine diagnostics in a single ## Inspectability section`);
  // Migration PRs combine base and incoming requirements for the same section.
  const titles = required.map(title => canonical && headingIdentity(title) === 'observability' ? 'Inspectability' : title);
  for (const title of new Set(titles)) {
    const matches = sections.filter(h => headingIdentity(h.title) === headingIdentity(title));
    if (!matches.length) { errors.push(`${file}:1: Missing section: ${title}`); continue; }
    const misplaced = matches.find(h => h.level !== 2);
    if (misplaced) { errors.push(`${file}:${misplaced.line + 1}: Use a level-two heading: ## ${title}`); continue; }
    for (const heading of matches) {
      const end = sections.find(h => h.line > heading.line && h.level <= heading.level)?.line ?? lines.length;
      const childHeadings = new Set(sections.filter(h => h.line > heading.line && h.line < end).flatMap(h => Array.from({ length: h.start - h.line }, (_, index) => h.line + index)));
      const body = contentLines.slice(heading.start, end).filter((line, index) => !childHeadings.has(index + heading.start) && !/^ {0,3}(?:`{3,}|~{3,})[^\n]*$/.test(line)).join('\n').trim();
      const plain = body.replace(/[*_`#>]/g, '').trim();
      if (!/[\p{L}\p{N}]/u.test(plain)) errors.push(`${file}:${heading.line + 1}: Empty section: ${title}`);
      else if (placeholderReason(plain)) errors.push(`${file}:${heading.line + 1}: Not applicable needs a reason: ${title}`);
    }
  }
  return errors;
}
async function expand(pattern) {
  const absolute = resolve(pattern).split(sep).join('/');
  if (!/[?*]/.test(absolute)) return [resolve(pattern)];
  const prefix = absolute.slice(0, absolute.search(/[?*]/));
  const root = prefix.slice(0, prefix.lastIndexOf('/')) || '/';
  const found = filesUnder(root, { skipLinks: true, excludeDirs: ['.git', 'node_modules'] }).filter(path => matchesGlob(path.split(sep).join('/'), absolute));
  if (!found.length) throw new Error(`${pattern}:1: No documents match`);
  return found.sort();
}
export async function main(args) {
  const opts = parseArgs(args, { values: ['--pr', '--config'], repeat: ['--docs'] });
  if (opts._.length || Boolean(opts['--pr']) === Boolean(opts['--docs'])) throw new UsageError('Usage: gate-sections.mjs (--pr <file|-> | --docs <glob>...) [--config <path>]');
  const configPath = opts['--config'] ?? resolve('.geppetto/config.json');
  const config = opts['--config'] || await exists(configPath) ? await jsonFile(configPath) : {};
  const kind = opts['--pr'] ? 'pr' : 'featureDocs';
  const required = config.sections?.[kind] ?? defaultConfig().sections[kind];
  if (!Array.isArray(required) || required.some(h => typeof h !== 'string' || !h.trim())) throw new Error(`${configPath}:1: sections.${kind} must be an array of nonempty headings`);
  const files = opts['--pr'] ? [opts['--pr']] : [...new Set((await Promise.all(opts['--docs'].map(expand))).flat())];
  let errors = [];
  for (const file of files) {
    const text = file === '-' ? readFileSync(0, 'utf8') : await readFile(file, 'utf8');
    errors.push(...checkSections(text, required, file === '-' ? '<stdin>' : file));
  }
  if (errors.length) { console.error(errors.join('\n')); return 1; }
  console.log(`Sections OK (${files.length} document${files.length === 1 ? '' : 's'})`);
  return 0;
}
if (isMain(import.meta.url)) await cli(main);
