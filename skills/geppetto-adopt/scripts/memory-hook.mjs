import { stateRoot } from './project-records.mjs';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, realpath, readlink, unlink } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { cli, isMain, hookMain, UsageError, projectRoot, remapProjectAlias, userHome, jsonFile, atomicJson, ignoreLocalFiles, contained, claimFile, commandSignal, gitOutput, rejectSymlinks, withCommandDeadline } from './common.mjs';
import { memorySettings } from './memory-config.mjs';
import { logHookEvent } from './hook-events.mjs';
import { redact } from './signal.mjs';
import { memoryCatalog, memoryIndex } from './memory-index.mjs';
import { withTurnLock } from './turn-messages.mjs';
import { toolName } from './turn-checks.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
function writtenPaths(event) {
  const tool = toolName(event).replace(/^mcp__\w+__/i, '').toLowerCase();
  const input = event.tool_input;
  if (tool === 'apply_patch') {
    const patch = typeof input === 'string' ? input : input?.input ?? input?.patch ?? '';
    return typeof patch === 'string' ? [...patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)\r?$/gm)].map(match => match[1].trim()) : [];
  }
  if (!['write', 'edit', 'multiedit', 'write_file', 'write_text_file', 'append_file', 'edit_file'].includes(tool)) return [];
  const edits = Array.isArray(input?.edits) ? input.edits : [];
  return [input?.file_path ?? input?.path ?? input?.Path, ...edits.map(edit => edit?.file_path ?? edit?.path ?? edit?.Path)].filter(path => typeof path === 'string');
}

async function fileDigest(file) {
  const stat = await lstat(file);
  if (stat.isSymbolicLink()) return digest(await readlink(file));
  if (!stat.isFile()) return String(stat.mode);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal: commandSignal() })) hash.update(chunk);
  return hash.digest('hex');
}

function publishedRevisions(git, branch, trackingRef, trackingRemote) {
  if (trackingRemote && trackingRemote !== '.') return [`^${trackingRef}`];
  const remotes = git(['remote']).split(/\r?\n/).filter(Boolean);
  if (!remotes.length) return [];
  if (branch === '(detached)') return ['--not', '--remotes', '--not'];
  const configuredRemote = git(['config', '--default', '', '--get', `branch.${branch}.pushRemote`]) ||
    git(['config', '--default', '', '--get', 'remote.pushDefault']) ||
    git(['config', '--default', '', '--get', `branch.${branch}.remote`]);
  const remote = remotes.includes(configuredRemote) ? configuredRemote
    : remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : null;
  if (!remote) return ['--not', '--remotes', '--not'];
  const ref = `refs/remotes/${remote}/${branch}`;
  if (git(['for-each-ref', '--format=%(refname)', ref]).split(/\r?\n/).includes(ref)) return [`^${ref}`];
  return ['--not', `--remotes=${remote}`, '--not'];
}

async function memorySnapshot(localPath, git, { captureBranchTips = false } = {}) {
  // An absent .git must not make Git inspect an enclosing project instead.
  await lstat(resolve(localPath, '.git'));
  const entries = git(['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v2',
    '--branch', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=dirty'], { trim: false }).split('\0');
  const head = entries.find(entry => entry.startsWith('# branch.oid '))?.slice('# branch.oid '.length);
  if (!head) throw new Error('Memory Git status omitted HEAD');
  const branch = entries.find(entry => entry.startsWith('# branch.head '))?.slice('# branch.head '.length);
  const branchRef = `refs/heads/${branch}`;
  const hasUpstream = entries.some(entry => entry.startsWith('# branch.upstream '));
  const branches = captureBranchTips || hasUpstream
    ? git(['for-each-ref', '--format=%(objectname) %(refname) %(upstream) %(upstream:remotename)',
      captureBranchTips ? 'refs/heads' : branchRef]).split(/\r?\n/).filter(Boolean).map(line => line.split(' '))
    : [];
  const [, , trackingRef, trackingRemote] = branches.find(([, ref]) => ref === branchRef) ?? [];
  const published = publishedRevisions(git, branch, trackingRef, trackingRemote);
  const dirty = new Map();
  for (const entry of entries) {
    if (!entry || entry.startsWith('# ')) continue;
    const metadata = /^(?:1(?: [^ ]+){7}|u(?: [^ ]+){9}|\?) /.exec(entry)?.[0];
    if (!metadata) throw new Error('Unrecognized memory Git status entry');
    const path = entry.slice(metadata.length);
    const [kind, xy, submodule, ...fields] = metadata.trimEnd().split(' ');
    const file = resolve(localPath, path);
    const hasWorktreeChange = kind === '?' || (kind === 'u' ? fields[3] !== '000000' : !['.', 'D'].includes(xy[1]));
    let content = '';
    if (hasWorktreeChange) {
      content = submodule?.startsWith('S') ? git(['-C', file, 'rev-parse', '--verify', 'HEAD']) : await fileDigest(file);
    }
    // Index object IDs and worktree hashes distinguish edits with the same status letters.
    dirty.set(path, digest(JSON.stringify([dirty.get(path), metadata, content])));
  }
  return {
    head: head === '(initial)' ? null : head, published, dirty: Object.fromEntries(dirty),
    ...(captureBranchTips && { branchTips: branches.map(([oid]) => oid) }),
  };
}

function bucketWritePaths(event, localPath) {
  if (event.hook_event_name !== 'PostToolUse' || event.tool_error || event.tool_response?.isError || event.tool_response?.is_error) return [];
  const cwd = event.tool_input?.workdir ?? event.tool_input?.cwd ?? event.cwd ?? localPath;
  const gitDir = resolve(localPath, '.git');
  return writtenPaths(event).map(path => remapProjectAlias(localPath, cwd, resolve(cwd, path)))
    .filter(path => contained(localPath, path) && !contained(gitDir, path) && relative(localPath, path))
    .map(path => relative(localPath, path));
}

async function trackBucketTurn(project, path, localPath, git, event) {
  const paths = bucketWritePaths(event, localPath);
  const newPrompt = event.hook_event_name === 'UserPromptSubmit' && !event.turn_id && !event.steering;
  if (!paths.length && !newPrompt && (await jsonFile(path, null))?.localPath === localPath) return {};
  if (!(await lstat(resolve(localPath, '.git')).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  }))) return {};
  await ignoreLocalFiles(project, ['/hook-state/', '/hook-events.jsonl']);
  return withTurnLock(path + '.lock', async () => {
    const prior = newPrompt ? null : await jsonFile(path, null);
    const state = prior?.localPath === localPath ? prior
      : { localPath, turn: event.turn_id ?? randomUUID(), ...await memorySnapshot(localPath, git, { captureBranchTips: true }), touched: [] };
    // A native write can be the first event, in which case its reported paths are already dirty.
    if (state !== prior) for (const name of paths) delete state.dirty[name];
    const firstWrite = paths.length && !state.touched.length;
    state.touched = [...new Set([...state.touched, ...paths])];
    if (state !== prior || paths.length) await atomicJson(path, state, { mode: 0o600 });
    if (!firstWrite) return {};
    const publish = (state.published?.length || state.upstream) ? ' and push' : '';
    const additionalContext = `You edited bucket memory (${localPath}). Before ending the turn, commit only your own paths with Memory-Event: save|refactor|remove${publish} ($geppetto-memory).`;
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } };
  });
}

async function bucketStop(path, localPath, git, event, log) {
  const baseline = await jsonFile(path, null);
  if (baseline?.localPath !== localPath) {
    await log(baseline ? 'error' : 'skipped', { diagnostic: 'Memory turn baseline unavailable' });
    return {};
  }
  const current = await memorySnapshot(localPath, git);
  const dirty = Object.keys(current.dirty).filter(name => current.dirty[name] !== baseline.dirty[name]);
  let unpushedCount = 0;
  if (current.published.length && current.head && current.head !== baseline.head) {
    // Exclude commits already reachable from any local branch at turn entry.
    const priorTips = new Set([baseline.head, ...baseline.branchTips].filter(Boolean));
    const input = [...priorTips].map(oid => `^${oid}\n`).join('');
    unpushedCount = Number(git(['rev-list', '--count', current.head, ...current.published, '--stdin'], { input }));
  }
  const pending = dirty.length > 0 || unpushedCount > 0;
  const block = pending && !event.stop_hook_active && await claimFile(`${path}.${digest(baseline.turn)}.blocked`);
  const status = block ? 'block' : pending ? 'second-stop' : current.published.length ? 'clean' : 'no-remote';
  await log(status, { dirtyCount: dirty.length, unpushedCount });
  if (!block) return {};
  const changes = [
    dirty.length && `Uncommitted paths: ${dirty.map(name => JSON.stringify(name)).join(', ')}.`,
    unpushedCount && `${unpushedCount} unpushed commit${unpushedCount === 1 ? '' : 's'}.`,
  ].filter(Boolean).join(' ');
  const publish = current.published.length ? ' and push to the configured remote (git push)' : '';
  return { decision: 'block', reason: `Bucket memory has unfinished work in ${localPath}. ${changes} In that checkout, commit only your own paths with Memory-Event: save|refactor|remove${publish}, following $geppetto-memory step 5.` };
}

/** Observe local Git state at turn entry and allow at most one recovery Stop per turn. */
export async function memorySyncGate(event, { home = userHome(), runCommand } = {}) {
  const phase = event.hook_event_name;
  if (process.env.GEPPETTO_LEARNING_CHILD === '1' || typeof event.session_id !== 'string' || !event.session_id ||
      !['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'].includes(phase)) return {};
  const started = performance.now();
  let project;
  const log = (status, details) => logHookEvent(project, {
    hook: 'memorySyncGate', event: phase, status, modelCalls: 0, costUsd: 0,
    dirtyCount: 0, unpushedCount: 0, durationMs: Math.round(performance.now() - started), ...details,
  }, event);
  try {
    project = await projectRoot(event.cwd ?? '.');
    const memory = await memorySettings(project, home);
    if (!memory?.repo || !memory.localPath) return {};
    const { localPath } = memory;
    const path = resolve(stateRoot(project), 'hook-state', digest(event.session_id),
      `memory-sync-${event.turn_id ? digest(event.turn_id) : 'current'}.json`);
    await rejectSymlinks(path);
    const git = (args, options) => gitOutput(localPath, args, { execute: runCommand, label: `Memory Git ${args[0] === '--no-optional-locks' ? 'status' : args[0]}`, detail: false, ...options });
    return phase === 'Stop' ? await bucketStop(path, localPath, git, event, log)
      : await trackBucketTurn(project, path, localPath, git, event);
  } catch (error) {
    const diagnostic = error.code ?? error.cause?.code ?? redact(error.message).replace(/[\r\n]+/g, ' ').slice(0, 300);
    try { if (project) await withCommandDeadline(2500, () => log('error', { diagnostic }), { renew: true }); }
    catch { console.error(`Geppetto memorySyncGate diagnostic (${phase}): ${diagnostic}`); }
    return {};
  }
}
/** Reuse PostToolUse dispatch; native writes need no provider or learning threshold. */
export async function nativeMemoryEvent(event, { home = userHome() } = {}) {
  if (process.env.GEPPETTO_LEARNING_CHILD === '1' || typeof event.session_id !== 'string' || !event.session_id || !['UserPromptSubmit', 'PostToolUse'].includes(event.hook_event_name)) return {};
  const paths = event.hook_event_name === 'PostToolUse' ? writtenPaths(event) : [];
  if (event.hook_event_name === 'PostToolUse' && (!paths.length || event.tool_response?.isError || event.tool_error)) return {};
  const project = await projectRoot(event.cwd ?? '.');
  const memory = await memorySettings(project, home);
  if (!memory?.repo || !memory.localPath) return {};
  const session = createHash('sha256').update(event.session_id).digest('hex');
  const state = resolve(stateRoot(project), 'hook-state', session);
  const turnPath = resolve(state, 'native-turn.json');
  if (event.hook_event_name === 'UserPromptSubmit') {
    await ignoreLocalFiles(project, ['/hook-state/', '/hook-events.jsonl']);
    await atomicJson(turnPath, { turn: event.turn_id ?? randomUUID() }); return {};
  }
  const user = await jsonFile(resolve(home, '.claude/settings.json'), {});
  const shared = await jsonFile(resolve(project, '.claude/settings.json'), {});
  const local = await jsonFile(resolve(project, '.claude/settings.local.json'), {});
  const native = local.autoMemoryDirectory ?? shared.autoMemoryDirectory ?? user.autoMemoryDirectory;
  const rawDirectory = native ? resolve(/^~[\\/]/.test(native) ? home : project, native.replace(/^~[\\/]/, '')) : null;
  const directory = rawDirectory ? remapProjectAlias(project, event.cwd, rawDirectory) : null;
  const codex = resolve(process.env.CODEX_HOME || resolve(home, '.codex'), 'memories');
  const touched = paths.map(path => remapProjectAlias(project, event.cwd, resolve(event.cwd ?? project, path))).filter(path => contained(codex, path) || directory && contained(directory, path) || /\/\.claude\/projects\/[^/]+\/memory\//.test(path.replaceAll('\\', '/')));
  if (!touched.length) return {};
  const turn = event.turn_id ?? (await jsonFile(turnPath, {})).turn ?? 'session';
  const marker = resolve(state, `native-${createHash('sha256').update(turn).digest('hex')}`);
  await ignoreLocalFiles(project, ['/hook-state/', '/hook-events.jsonl']);
  await mkdir(state, { recursive: true });
  if (!await claimFile(marker)) return {};
  const inBucket = directory && contained(resolve(memory.localPath, 'buckets'), directory) && touched.some(path => contained(directory, path));
  const text = inBucket ? 'You saved to native memory inside bucket memory; keep the bucket index in step through $geppetto-memory.' : 'You saved to native memory. If it is a durable, generalizable lesson, also save it to bucket memory through $geppetto-memory.';
  try { await logHookEvent(project, { hook: 'nativeMemory', event: 'PostToolUse', session, turn, inBucket: Boolean(inBucket), injectedBytes: Buffer.byteLength(text), modelCalls: 0, costUsd: 0 }, event); }
  catch (error) { await unlink(marker); throw error; }
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } };
}
async function sessionContext(memory) {
  const catalog = await memoryCatalog(memory);
  const global = catalog.filter(bucket => bucket.scope === 'global'); const project = catalog.filter(bucket => bucket.scope !== 'global');
  const rootIndex = resolve(await realpath(memory.localPath), 'index.md');
  const listing = bucket => `${bucket.name} - ${bucket.description} (buckets/${bucket.name}/index.md)`;
  const parts = [`Memories live here: ${memory.localPath} (${memory.repo}). This is your memory: read and update it through $geppetto-memory. Start with ${rootIndex}. Before other work, read the indexes and pages that may apply to the task, global buckets included. Saving tokens or context never means skipping these reads: pages are short and may hold the maintainer's preferences and decisions for this task; judge their applicability as $geppetto-memory describes.`, 'Global buckets:', ...global.map(listing), 'Project buckets:', ...project.map(listing)];
  for (const bucket of memory.buckets) {
    let index;
    try { index = await memoryIndex(memory, bucket); }
    catch (error) { if (error.code !== 'ENOENT') throw error; index = `Unavailable: configured bucket index is missing (${bucket}).`; }
    parts.push(`PROJECT bucket index (${bucket}):\n${index}`);
  }
  return parts.join('\n');
}
export async function handleMemoryEvent(event, options = {}) {
  if (process.env.GEPPETTO_LEARNING_CHILD === '1') return {};
  const { home } = options;
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw new UsageError('Memory hook input must be an event object');
  const name = event.hook_event_name ?? 'SessionStart';
  if (name !== 'SessionStart') return {};
  const project = await projectRoot(event.cwd ?? '.');
  let text; let status = 'ok';
  try {
    const memory = await memorySettings(project, home);
    if (!memory) return {};
    text = await sessionContext(memory);
  } catch (error) { status = 'unavailable'; text = `Memory is configured but unavailable: ${redact(error.message).replace(/\s+/g, ' ')}`; }
  await logHookEvent(project, { hook: 'memory', event: name, status, injectedBytes: Buffer.byteLength(text), modelCalls: 0, costUsd: 0 }, event);
  return { hookSpecificOutput: { hookEventName: name, additionalContext: text } };
}
export const main = args => hookMain(args, 'Memory hook', handleMemoryEvent);
if (isMain(import.meta.url)) await cli(main);
