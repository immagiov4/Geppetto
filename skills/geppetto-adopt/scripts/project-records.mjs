import { readFile, readdir, mkdir, writeFile, rename, unlink, realpath } from 'node:fs/promises';
import { existsSync, lstatSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { commandSignal, ignoreLocalFiles, remainingCommandTime, run, rejectSymlinks, recordContext, userHome } from './common.mjs';

const journals = ['signals', 'turns', 'reviews', 'reads', 'hook-events', 'category-proposals', 'metrics'];
const digest = text => createHash('sha256').update(text).digest('hex');
function* rows(text) {
  for (const line of text.split('\n')) {
    remainingCommandTime();
    if (line.trim()) yield JSON.parse(line);
  }
}

function ephemeralPath(root) {
  try {
    const canonical = realpathSync.native(root).replace(/^[A-Z]:/, drive => drive.toLowerCase());
    const { dev, ino, birthtimeNs } = statSync(canonical, { bigint: true });
    const key = digest([dev, ino || canonical, birthtimeNs].join('\0')).slice(0, 24);
    return resolve(userHome(), '.geppetto/ephemeral', key);
  } catch { return; }
}

// The root mtime also tracks activity below hook-state, where writes never touch the parent.
function ephemeralRoot(root) {
  const current = ephemeralPath(root);
  if (!current) throw new Error('Cannot resolve Geppetto storage for ' + root);
  const parent = dirname(current);
  try {
    if (lstatSync(dirname(parent)).isSymbolicLink() || lstatSync(parent).isSymbolicLink()) return current;
    const now = new Date(), cutoff = now.getTime() - 30 * 86400000;
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9]{24}$/.test(entry.name)) continue;
      const path = resolve(parent, entry.name);
      try {
        if (path === current) utimesSync(path, now, now);
        else if (lstatSync(path).mtimeMs < cutoff) {
          rmSync(resolve(path, 'hook-state'), { recursive: true, force: true });
          // Journals can contain the only record that a legacy signal was closed.
          if (!readdirSync(path).length) rmdirSync(path);
        }
      } catch { /* An active hook or a locked file can defer cleanup. */ }
    }
  } catch { /* A missing or unreadable cache must not stop the hook. */ }
  return current;
}

function resolveStorage(root, shared) {
  const local = resolve(root, '.geppetto');
  const adopted = existsSync(resolve(local, 'config.json'));
  if (!shared && adopted) return { directory: local };
  const git = run('git', ['rev-parse', '--path-format=absolute', shared ? '--git-common-dir' : '--git-dir'], { cwd: root, timeout: 2500 });
  if (git.status === 0) return { directory: resolve(git.stdout.trim(), 'geppetto'), git: true };
  if (existsSync(resolve(root, '.git'))) throw new Error(`Cannot resolve shared Geppetto storage: ${git.stderr || git.error?.message}`);
  return { directory: adopted ? local : ephemeralRoot(root), git: false };
}

// Resolve once per hook. The next event must see adoption even in a long-lived adapter.
const eventStorage = new WeakMap();
function storage(root, shared) {
  const event = recordContext.getStore();
  if (!event) return resolveStorage(root, shared);
  let cache = eventStorage.get(event);
  if (!cache || cache.root !== root) {
    cache = { root };
    eventStorage.set(event, cache);
  }
  const key = shared ? 'journals' : 'checkout';
  return cache[key] ??= resolveStorage(root, shared);
}

/** Active gates belong to one checkout. Only journals are shared between worktrees. */
export const stateRoot = root => storage(root, false).directory;
export const projectStorage = root => storage(root, true);
export const projectDataPath = (root, name) => resolve(projectStorage(root).directory, name);

async function readOptional(path) {
  await rejectSymlinks(path);
  try { return await readFile(path, { encoding: 'utf8', signal: commandSignal() }); } catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
}

export function machineProject(project) {
  const git = run('git', ['-C', project, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']);
  const [gitDir, commonDir] = git.stdout?.trim().split(/\r?\n/) ?? [];
  if (git.status !== 0 || gitDir === commonDir) return project;
  const [worktree, kind] = worktreeFields(project, run);
  return kind === 'bare' ? project : resolve(worktree.slice('worktree '.length));
}

function worktreeFields(root, execute) {
  // Windows paths cannot contain line breaks, and Git for Windows 2.35 lacks -z.
  const windows = process.platform === 'win32';
  const args = ['-c', 'core.quotePath=false', 'worktree', 'list', '--porcelain'];
  if (!windows) args.push('-z');
  const listing = execute('git', args, { cwd: root, timeout: 2500 });
  if (!windows && listing.status === 129) throw new Error('Update Git to a version that supports git worktree list --porcelain -z.');
  if (listing.status !== 0) throw new Error(listing.error?.code ?? 'Git worktree discovery failed');
  return listing.stdout.split(windows ? /\r?\n/ : '\0');
}

export function worktreePaths(root, execute = run) {
  return worktreeFields(root, execute).filter(field => field.startsWith('worktree ')).map(field => field.slice('worktree '.length));
}
/** Immutable imports make repeated/concurrent migration safe and leave the originals intact. */
async function recoverProjectRecords(root, imports, git) {
  const roots = git ? worktreePaths(root) : [root];
  for (const worktree of roots) {
    const ephemeral = ephemeralPath(worktree);
    if (git) {
      const common = resolve(worktree) !== resolve(root) && run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: worktree, timeout: 2500 });
      if (common && (common.status !== 0 || realpathSync.native(common.stdout.trim()) !== realpathSync.native(dirname(dirname(imports))))) continue;
      const local = resolve(worktree, '.geppetto');
      await importJournals(worktree, local, imports);
      // Git may have been initialized after adoption.
      const previous = resolve(local, 'legacy');
      if (existsSync(previous)) {
        await rejectSymlinks(previous);
        for (const file of await readdir(previous)) {
          if (!/^[\w-]+-[a-f0-9]{64}\.json$/.test(file)) continue;
          const { name, text } = JSON.parse(await readOptional(resolve(previous, file)));
          if (journals.includes(name) && typeof text === 'string') await importJournal(worktree, imports, name, text);
        }
      }
    }
    if (ephemeral && existsSync(ephemeral)) await importJournals(worktree, ephemeral, imports);
  }
}

async function importJournals(worktree, source, imports) {
  for (const name of journals) {
    remainingCommandTime();
    const text = await readOptional(resolve(source, `${name}.jsonl`));
    if (text.trim()) await importJournal(worktree, imports, name, text);
  }
}

async function importJournal(worktree, imports, name, text) {
  const target = resolve(imports, `${name}-${digest(worktree + '\0' + text)}.json`);
  if (existsSync(target)) return;
  await rejectSymlinks(imports);
  if (imports === resolve(worktree, '.geppetto/legacy')) await ignoreLocalFiles(worktree, ['/legacy/', '/' + name + '.jsonl']);
  await mkdir(imports, { recursive: true });
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify({ worktree: resolve(worktree), name, text }), { flag: 'wx', mode: 0o600 });
    await rename(temp, target);
  } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

export async function projectRecords(root, name, { currentWorktree = false, recover = true } = {}) {
  if (!journals.includes(name)) throw new Error(`Unknown Geppetto journal: ${name}`);
  const { directory, git } = projectStorage(root), records = [];
  const local = resolve(root, '.geppetto');
  if (git || directory === local) {
    const imports = resolve(directory, 'legacy');
    const filename = new RegExp('^' + name + '-[a-f0-9]{64}\\.json$');
    if (recover) await recoverProjectRecords(root, imports, git);
    for (const file of (await readdir(imports).catch(error => { if (error.code === 'ENOENT') return []; throw error; })).sort()) {
      remainingCommandTime();
      if (!filename.test(file)) continue;
      const imported = JSON.parse(await readOptional(resolve(imports, file)));
      if (typeof imported?.text !== 'string') continue;
      for (const row of rows(imported.text)) records.push({ ...row, worktree: row.worktree ?? imported.worktree });
    }
  } else if (recover) {
    for (const row of rows(await readOptional(resolve(local, `${name}.jsonl`)))) records.push(row);
  }
  for (const row of rows(await readOptional(resolve(directory, `${name}.jsonl`)))) records.push(row);
  const unique = new Map();
  for (const row of records) {
    remainingCommandTime();
    if (currentWorktree && row.worktree && resolve(row.worktree) !== resolve(root)) {
      try { if (await realpath(row.worktree) !== await realpath(root)) continue; }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    }
    unique.set(JSON.stringify(row), row);
  }
  return [...unique.values()].sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0));
}
