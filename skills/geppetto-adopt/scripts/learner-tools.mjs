import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { appendFile, readFile, writeFile, mkdir, readdir, lstat, realpath } from 'node:fs/promises';
import { resolve, relative, dirname, sep, matchesGlob } from 'node:path';
import { createInterface } from 'node:readline';
import { contained, isMain, userHome, gitOutput, rejectSymlinks } from './common.mjs';
import { redact, maintainEvidence } from './signal.mjs';
import { writeWeeklyProposals } from './weekly-report.mjs';
import { saveWeeklyDecision, weeklyShell } from './weekly-trial.mjs';
import { logReads } from './hook-events.mjs';
const blocked = part => /^(?:\.git|\.geppetto|\.codex|\.claude|\.agents|node_modules|\.env(?:\..*)?|.*\.(?:pem|key))$/i.test(part);
function blockedPath(parts, directory = false) {
  if (/^\.(?:agents|claude)$/i.test(parts[0])) {
    if (directory && parts.length === 1) return false;
    if (parts[1]?.toLowerCase() !== 'skills') return true;
    parts = parts.slice(2);
  }
  return parts.some(blocked);
}
export class LearningScopeError extends Error {}

function curationReadPath(root, path, files = []) {
  if (typeof path !== 'string') return undefined;
  const key = memoryPathKey(resolve(root, path));
  return files.find(file => memoryPathKey(file) === key);
}
export async function learningFilePath(root, name) {
  if (typeof name !== 'string' || !name || name.includes('\0')) throw new LearningScopeError('A project-relative file path is required');
  const path = resolve(root, name);
  if (!contained(root, path) || path === root || blockedPath(relative(root, path).split(sep))) throw new LearningScopeError('File is outside the learning scope');
  for (let current = path; current !== root; current = dirname(current)) {
    try { if ((await lstat(current)).isSymbolicLink()) throw new LearningScopeError('Learning file paths must not use symbolic links'); }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; }
  }
  return path; }
async function listFiles(root, directory = root) {
  const names = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const path = resolve(directory, entry.name);
    const name = relative(root, path);
    if (blockedPath(name.split(sep), entry.isDirectory()) || entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) names.push(...await listFiles(root, path));
    else if (entry.isFile()) names.push(relative(root, path).split(sep).join('/'));
  }
  return names; }
/** File-only MCP boundary; neither shell, delegation nor publication is exposed. */
export async function learningFileTool(root, name, args, readOnly = false, referenceRoot = null, telemetry = {}) {
  const requestedRoot = resolve(root);
  root = await realpath(root);
  if (typeof args.path === 'string' && contained(requestedRoot, resolve(requestedRoot, args.path))) args = { ...args, path: resolve(root, relative(requestedRoot, resolve(requestedRoot, args.path))) };
  const read = async path => { const text = redact(await readFile(path, 'utf8')); await logReads({ cwd: telemetry.recordRevision ? requestedRoot : root, session_id: 'maintenance', hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { path } }, { home: telemetry.home, readRoot: root, reference: telemetry.recordRevision && requestedRoot !== root && contained(root, path) ? gitOutput(root, ['rev-parse', 'HEAD']) : undefined }); return text; };
  if (name === 'ProposeExperiments') {
    if (!telemetry.maintenance || readOnly || !telemetry.weeklyDraft) throw new Error('Weekly proposal capability is unavailable');
    await writeWeeklyProposals(telemetry.weeklyDraft, args.proposals);
    return 'Saved weekly proposals';
  }
  if (name === 'MaintainEvidence') { if (!telemetry.maintenance || readOnly) throw new Error('Maintenance capability is unavailable'); await maintainEvidence(root, args); return 'Evidence maintenance saved'; }
  if (name === 'RunWeeklyCommand' || name === 'SaveWeeklyDecision') {
    if (!telemetry.trial || readOnly) throw new Error('Weekly trial capability is unavailable');
    return name === 'RunWeeklyCommand' ? weeklyShell(root, args.command, telemetry.trial) : saveWeeklyDecision(telemetry.trial.decision, args);
  }
  if (name === 'Read' && telemetry.maintenance) {
    const allowed = curationReadPath(requestedRoot, args.path, telemetry.weeklyReads);
    if (allowed) {
      await rejectSymlinks(allowed);
      if (!(await lstat(allowed)).isFile()) throw new LearningScopeError('Curation context must be a regular file');
      return read(allowed);
    }
  }
  if (name === 'Read' && referenceRoot) {
    const requestedReference = resolve(referenceRoot);
    referenceRoot = await realpath(referenceRoot);
    const path = resolve(root, args.path);
    if (path === resolve(userHome(), '.geppetto/integrations.md')) return read(path);
    for (const [base, requestedBase] of [[referenceRoot, requestedReference], [resolve(referenceRoot, '../integrations'), resolve(requestedReference, '../integrations')]]) {
      const candidate = contained(requestedBase, path) ? resolve(base, relative(requestedBase, path)) : path;
      if (contained(base, candidate)) return read(await learningFilePath(base, candidate));
    }
  }
  if (name === 'Glob' || name === 'Grep') {
    const files = (await listFiles(root)).filter(file => !args.glob || matchesGlob(file, args.glob));
    if (name === 'Glob') return files.join('\n');
    if (typeof args.text !== 'string' || !args.text) throw new Error('Grep needs literal text');
    const found = [];
    for (const file of files) {
      const text = await readFile(await learningFilePath(root, file), 'utf8');
      for (const [index, line] of text.split(/\r?\n/).entries()) if (line.includes(args.text)) found.push(`${file}:${index + 1}:${redact(line)}`);
    }
    return found.join('\n');   }
  const path = await learningFilePath(root, args.path);
  if (name === 'Read') return read(path);
  if (readOnly || !['Edit', 'Write'].includes(name)) throw new Error('Tool is unavailable in this learning phase');
  if (name === 'Write' && typeof args.content !== 'string') throw new Error('Write needs text content');
  if (name === 'Edit' && (typeof args.oldText !== 'string' || !args.oldText || typeof args.newText !== 'string')) throw new Error('Edit needs oldText and newText');
  const original = name === 'Edit' ? await readFile(path, 'utf8') : null;
  if (original !== null && original.split(args.oldText).length !== 2) throw new Error('Edit requires exactly one matching occurrence');
  const content = original === null ? args.content : original.replace(args.oldText, () => args.newText);
  await mkdir(dirname(path), { recursive: true }); await writeFile(path, content);
  return 'Saved project file'; }
export const memoryPathKey = name => (process.platform === 'win32' ? name.toLowerCase() : name).replaceAll('\\', '/');
export const memoryDigest = content => createHash('sha256').update(content).digest('hex');
export function memoryScope(name, buckets = []) {
  const [, bucket] = /^buckets\/([^/]+)/.exec(memoryPathKey(name)) ?? [];
  if (!bucket) return true;
  return buckets.length ? buckets.includes(bucket) : bucket !== 'private';
}
export const memoryMarkdown = name => /\.md$/i.test(name) && !/(^|[/\\])(?:AGENTS|jobs)\.md$/i.test(name) && !blockedPath(name.split(/[/\\]/));
const schemas = JSON.parse(readFileSync(new URL('./learning-contracts.json', import.meta.url), 'utf8')).tools;
if (isMain(import.meta.url)) {
  const weeklyDraft = process.argv[6] || null;
  const weeklyReads = JSON.parse(process.argv[7] || '[]');
  const weeklyErrors = process.argv[8];
  const trial = JSON.parse(process.argv[9] || 'null');
  const root = resolve(process.argv[2]); const readOnly = process.argv[3] === 'read-only'; const allowed = JSON.parse(process.argv[4] ?? '[]'); const referenceRoot = process.argv[5] || null;
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const request = JSON.parse(line); if (request.id === undefined) continue;
    let result;
    if (request.method === 'initialize') result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'geppetto-learning-files', version: '1.0.0' } };
    else if (request.method === 'tools/list') result = { tools: Object.entries(schemas).filter(([name]) => allowed.includes(name) && (!readOnly || !['Write', 'Edit', 'MaintainEvidence', 'ProposeExperiments'].includes(name))).map(([name, properties]) => ({ name, description: `${name} project files within the learning boundary`, inputSchema: { type: 'object', properties, required: Object.keys(properties).filter(key => !['glob', 'category'].includes(key)), additionalProperties: false } })) };
    else if (request.method === 'tools/call') {
      const { name, arguments: args } = request.params;
      const requiredPath = name === 'Read' && curationReadPath(root, args?.path, weeklyReads);
      try {
        if (!allowed.includes(name)) throw new Error('Tool outside the configured selection');
        const text = await learningFileTool(root, name, args, readOnly, referenceRoot, { recordRevision: !trial, maintenance: process.argv[3] === 'maintenance', weeklyDraft, weeklyReads, trial });
        if (weeklyErrors && requiredPath) {
          await appendFile(weeklyErrors, JSON.stringify({ read: requiredPath }) + '\n', { mode: 0o600 });
        }
        result = { content: [{ type: 'text', text }] };
      }
      catch {
        if (weeklyErrors && ['Read', 'ProposeExperiments'].includes(name)) {
          await appendFile(weeklyErrors, JSON.stringify({ refused: name, requiredPath: requiredPath || undefined }) + '\n', { mode: 0o600 });
        }
        result = { isError: true, content: [{ type: 'text', text: 'File operation rejected; verify the project path, tool and exact edit match.' }] };
      }
    } else if (request.method === 'ping') result = {};
    else { console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method unavailable' } })); continue; }
    console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
  }
}
